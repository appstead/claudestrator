package io.github.yuriibondar.claudestrator.engine

import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.Credentials
import com.intellij.credentialStore.generateServiceName
import com.intellij.execution.RunContentExecutor
import com.intellij.execution.configurations.PtyCommandLine
import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.execution.process.KillableProcessHandler
import com.intellij.execution.ui.RunContentDescriptor
import com.intellij.execution.ui.RunContentManager
import com.intellij.terminal.TerminalExecutionConsole
import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.ui.ConsoleViewContentType
import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessListener
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessHandler
import com.intellij.ide.BrowserUtil
import com.intellij.ide.actions.RevealFileAction
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.ide.projectView.ProjectView
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileChooser.FileChooserDescriptor
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.util.concurrency.AppExecutorUtil
import io.github.yuriibondar.claudestrator.settings.SettingsBridge
import java.awt.datatransfer.StringSelection
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * What the engine asks of an editor: show a message, open a file, pick a folder, keep a secret, run a terminal.
 * The sidecar's `vscode` stand-in (core/src/vscode-shim.ts) makes the requests; each gets exactly one answer.
 */
internal class HostRequests(private val project: Project, private val engine: EngineService) {
    private val processes = ConcurrentHashMap<Int, ProcessHandler>()
    private val shells = ConcurrentHashMap<Int, InteractiveShell.Session>()

    /** The engine's requests, one after another in the order it made them; what waits for you is shown on the UI thread. */
    private val queue = AppExecutorUtil.createBoundedApplicationPoolExecutor("Claudestrator requests", 1)

    /** Those of the password safe, in their order: it may ask for your keychain's password, which holds up no other request. */
    private val secrets = AppExecutorUtil.createBoundedApplicationPoolExecutor("Claudestrator secrets", 1)

    /** Takes a request; returns at once. */
    fun handle(id: Int, method: String, params: JsonElement?) = (if (method == "secret") secrets else queue).execute { answer(id, method, params) }

    private fun answer(id: Int, method: String, params: JsonElement?) {
        val p = params as? JsonObject ?: JsonObject()
        try {
            when (method) {
                "showMessage" -> showMessage(id, p) { engine.respond(id, it?.let(::JsonPrimitive)) }
                "openDialog" -> onEdt(id) { engine.respond(id, openDialog(p)) }
                "saveDialog" -> onEdt(id) { engine.respond(id, saveDialog(p)) }
                "openFile" -> onEdt(id) { openFile(p); engine.respond(id, null) }
                "reveal" -> onEdt(id) { reveal(p); engine.respond(id, null) }
                "openExternal" -> engine.respond(id, null).also { openExternal(p.str("url")) }
                "clipboard" -> engine.respond(id, null).also { CopyPasteManager.getInstance().setContents(StringSelection(p.str("text") ?: "")) }
                "secret" -> engine.respond(id, secret(p))
                "setSetting" -> engine.respond(id, null).also {
                    val key = p.str("key") ?: return@also
                    SettingsBridge.apply(project, key, p.get("value") ?: JsonNull.INSTANCE)
                    // An account or a folder picked in this project's dashboard: the other projects hear it too.
                    EngineService.settingsChanged(project, listOf(key), toOrigin = false)
                }
                "terminalOpen" -> engine.respond(id, null).also { terminalOpen(p) }
                "terminalShow" -> engine.respond(id, null).also { p.int("id")?.let { n -> shells[n]?.show() } }
                "terminalSend" -> engine.respond(id, null).also { p.int("id")?.let { n -> shells[n]?.send(p.str("text") ?: "") } }
                "terminalClose" -> engine.respond(id, null).also { terminalClose(p.int("id")) }
                else -> engine.respondError(id, "unknown request $method")
            }
        } catch (e: Exception) {
            engine.respondError(id, e.message ?: e.javaClass.simpleName)
        }
    }

    /**
     * Runs `block` on the UI thread. The engine waits for an answer to every request, so a block that throws, or that
     * cannot run because the project closed, still answers it, with an error.
     */
    private fun onEdt(id: Int, block: () -> Unit) = ApplicationManager.getApplication().invokeLater {
        if (project.isDisposed) return@invokeLater engine.respondError(id, "The project was closed")
        try {
            block()
        } catch (e: Exception) {
            engine.respondError(id, e.message ?: e.javaClass.simpleName)
        }
    }

    // ---------- messages ----------

    /**
     * A modal one blocks until a button is pressed (the engine uses these to confirm what cannot be undone);
     * the others are balloons whose buttons answer, and whose dismissal answers "nothing".
     */
    private fun showMessage(id: Int, p: JsonObject, answer: (String?) -> Unit) {
        val level = p.str("level") ?: "info"
        val message = p.str("message") ?: ""
        val detail = p.str("detail")
        val items = p.array("items").map { it.asString }
        if (p.bool("modal")) {
            onEdt(id) {
                val choices = (items + "Cancel").toTypedArray()
                val icon = when (level) {
                    "error" -> Messages.getErrorIcon()
                    "warning" -> Messages.getWarningIcon()
                    else -> Messages.getInformationIcon()
                }
                // The safe button has the focus: Enter must not confirm a deletion.
                val picked = Messages.showDialog(project, listOfNotNull(message, detail).joinToString("\n\n"), "Claudestrator", choices, choices.lastIndex, icon)
                answer(items.getOrNull(picked))
            }
            return
        }
        val type = when (level) {
            "error" -> NotificationType.ERROR
            "warning" -> NotificationType.WARNING
            else -> NotificationType.INFORMATION
        }
        val done = AtomicBoolean(false)
        val reply = { choice: String? -> if (done.compareAndSet(false, true)) answer(choice) }
        val notification = NotificationGroupManager.getInstance().getNotificationGroup("Claudestrator").createNotification("Claudestrator", message, type)
        if (detail != null) notification.setSubtitle(detail)
        items.forEach { item -> notification.addAction(NotificationAction.createSimpleExpiring(item) { reply(item) }) }
        notification.whenExpired { reply(null) }
        if (items.isEmpty()) reply(null)
        notification.notify(project)
    }

    // ---------- files ----------

    private fun openDialog(p: JsonObject): JsonElement {
        val folders = p.bool("canSelectFolders")
        val files = p.get("canSelectFiles")?.let { p.bool("canSelectFiles") } ?: !folders
        val descriptor = FileChooserDescriptor(files, folders, false, false, false, p.bool("canSelectMany"))
        p.str("title")?.let { descriptor.title = it }
        p.str("openLabel")?.let { descriptor.description = it }
        val start = p.str("defaultPath")?.let { LocalFileSystem.getInstance().refreshAndFindFileByPath(it) }
        val chosen = FileChooserFactory.getInstance().createFileChooser(descriptor, project, null).choose(project, start)
        if (chosen.isEmpty()) return JsonNull.INSTANCE
        return com.google.gson.JsonArray().also { a -> chosen.forEach { a.add(it.path) } }
    }

    /** A save dialog: the path chosen, or null. The file type is the first extension of the engine's first filter. */
    private fun saveDialog(p: JsonObject): JsonElement {
        val extension = p.obj("filters")?.entrySet()?.firstOrNull()?.value?.asJsonArray?.firstOrNull()?.asString ?: ""
        val descriptor = FileSaverDescriptor(p.str("title") ?: "Save", p.str("saveLabel") ?: "", extension)
        val wanted = p.str("defaultPath")?.let { File(it) }
        val saved = FileChooserFactory.getInstance().createSaveFileDialog(descriptor, project).save(wanted?.parentFile?.toPath(), wanted?.name) ?: return JsonNull.INSTANCE
        return JsonPrimitive(saved.file.path)
    }

    private fun openFile(p: JsonObject) {
        val vf = localFile(p.str("path") ?: return) ?: return
        OpenFileDescriptor(project, vf).navigate(true)
    }

    private fun reveal(p: JsonObject) {
        val path = p.str("path") ?: return
        if (p.bool("inOS")) return RevealFileAction.openFile(File(path))
        localFile(path)?.let { ProjectView.getInstance(project).select(null, it, true) }
    }

    private fun localFile(path: String): VirtualFile? = LocalFileSystem.getInstance().refreshAndFindFileByIoFile(File(path))

    /** The engine gives links from its own data (a PR address, a docs link); only web links leave the IDE. */
    private fun openExternal(url: String?) {
        if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) BrowserUtil.browse(url)
    }

    // ---------- secrets ----------

    private fun secret(p: JsonObject): JsonElement {
        val key = p.str("key") ?: error("secret: no key")
        val attributes = CredentialAttributes(generateServiceName("Claudestrator", key))
        val safe = PasswordSafe.instance
        return when (p.str("op")) {
            "get" -> safe.getPassword(attributes)?.let(::JsonPrimitive) ?: JsonNull.INSTANCE
            "store" -> JsonNull.INSTANCE.also { safe.set(attributes, Credentials(key, p.str("value") ?: "")) }
            "delete" -> JsonNull.INSTANCE.also { safe.set(attributes, null) }
            else -> error("secret: unknown operation")
        }
    }

    // ---------- terminals ----------

    private fun terminalOpen(p: JsonObject) {
        val id = p.int("id") ?: return
        val name = p.str("name") ?: "Claude"
        val cwd = p.str("cwd") ?: project.basePath
        val command = p.get("command")?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asString }
        val env = p.obj("env")
        when {
            command == null -> openShell(id, cwd)
            env?.has(SESSION_ENV) == true -> runInTerminal(id, name, command, cwd, env)
            else -> runProcess(id, name, command, cwd, env)
        }
    }

    /**
     * A Claude Code session the engine opens (it marks its terminals with [SESSION_ENV]): an interactive program, so it
     * runs in a pseudo-terminal, shown in a terminal console in the Run tool window, where you type to it.
     */
    private fun runInTerminal(id: Int, name: String, command: List<String>, cwd: String?, env: JsonObject) {
        val line = PtyCommandLine(command).withInitialColumns(TERMINAL_COLUMNS).withInitialRows(TERMINAL_ROWS).withConsoleMode(false)
        line.withParentEnvironmentType(GeneralCommandLine.ParentEnvironmentType.CONSOLE).withCharset(StandardCharsets.UTF_8)
        cwd?.let { line.withWorkDirectory(it) }
        withEnv(line, env)
        line.environment.putIfAbsent("TERM", "xterm-256color")
        val handler = KillableProcessHandler(line)
        processes[id] = handler
        handler.addProcessListener(object : ProcessListener {
            override fun processTerminated(event: ProcessEvent) {
                processes.remove(id)
                engine.terminalClosed(id, event.exitCode)
            }
        })
        ApplicationManager.getApplication().invokeLater({
            val console = TerminalExecutionConsole(project, handler)
            RunContentManager.getInstance(project).showRunContent(DefaultRunExecutor.getRunExecutorInstance(), RunContentDescriptor(console, handler, console.component, name))
            handler.startNotify()
        }, project.disposed)
    }

    /** `null` in the engine's env means "unset this one". */
    private fun withEnv(line: GeneralCommandLine, env: JsonObject?) {
        env?.entrySet()?.forEach { (k, v) -> if (v.isJsonNull) line.environment.remove(k) else line.environment[k] = v.asString }
    }

    /** A one-off process (a sign-in) in the Run tool window, its output as it prints it; the engine hears when it ends. */
    private fun runProcess(id: Int, name: String, command: List<String>, cwd: String?, env: JsonObject?) {
        val line = GeneralCommandLine(command).withParentEnvironmentType(GeneralCommandLine.ParentEnvironmentType.CONSOLE).withCharset(StandardCharsets.UTF_8)
        cwd?.let { line.withWorkDirectory(it) }
        withEnv(line, env)
        val handler = OSProcessHandler(line)
        processes[id] = handler
        handler.addProcessListener(object : ProcessListener {
            override fun processTerminated(event: ProcessEvent) {
                processes.remove(id)
                engine.terminalClosed(id, event.exitCode)
            }
        })
        // run() attaches the console and starts the process, so its first lines (the sign-in link) are shown too.
        ApplicationManager.getApplication().invokeLater({ RunContentExecutor(project, handler).withTitle(name).withActivateToolWindow(true).run() }, project.disposed)
    }

    /** Registered at once: the engine opens the shell and types into it in the next breath (see InteractiveShell). */
    private fun openShell(id: Int, cwd: String?) {
        shells[id] = InteractiveShell.open(project, cwd)
    }

    private fun terminalClose(id: Int?) {
        id ?: return
        processes.remove(id)?.destroyProcess()
        shells.remove(id)?.close()
    }

    private companion object {
        /** Set in a terminal the engine opens for a Claude Code session (vscode/src/terminals.ts, TERMINAL_ENV). */
        const val SESSION_ENV = "CLAUDESTRATOR_TERMINAL"
        const val TERMINAL_COLUMNS = 120
        const val TERMINAL_ROWS = 40
    }
}
