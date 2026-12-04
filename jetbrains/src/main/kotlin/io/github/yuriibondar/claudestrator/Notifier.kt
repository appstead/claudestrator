package io.github.yuriibondar.claudestrator

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.intellij.ide.BrowserUtil
import com.intellij.notification.Notification
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import io.github.yuriibondar.claudestrator.engine.EngineService
import io.github.yuriibondar.claudestrator.engine.array
import io.github.yuriibondar.claudestrator.engine.bool
import io.github.yuriibondar.claudestrator.engine.jsonOf
import io.github.yuriibondar.claudestrator.engine.str
import io.github.yuriibondar.claudestrator.settings.ClaudestratorConfigurable
import io.github.yuriibondar.claudestrator.ui.Dashboard
import io.github.yuriibondar.claudestrator.ui.DashboardEditorProvider
import io.github.yuriibondar.claudestrator.ui.Routes
import java.util.concurrent.ConcurrentHashMap

/**
 * What a task needing you, finishing, failing or asking for permission says outside the dashboard: the core's notice
 * (core/src/notices.ts), which the sidecar sends with the event, shown as it is. Its words come from tasks, agents and
 * tools, and a notification's content is HTML: every word is escaped.
 */
internal class Notifier(private val project: Project, private val engine: EngineService) {
    private val permissions = ConcurrentHashMap<String, Notification>()

    /** On the UI thread. [notice] is null when the event shows nothing, at this notifications level or at all. */
    fun onEngineEvent(name: String, data: JsonElement?, notice: JsonObject?) {
        // The one event whose data is not an object: the id of a permission answered elsewhere (the dashboard, a stop).
        if (name == "permissionDone") {
            (data as? JsonPrimitive)?.takeIf { it.isString }?.asString?.let { permissions.remove(it)?.expire() }
            return
        }
        val n = notice ?: return
        if (n.bool("whenAway") && DashboardEditorProvider.isVisible(project)) return
        val text = n.str("text") ?: return
        val taskId = n.str("taskId")
        val actions = n.array("actions").mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.asString }
        // A PR's value is what `gh` printed: only a web address is opened.
        val prs = n.array("prs").mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.asString }.filter { WEB.matches(it) }
        val requestId = if (name == "permission") (data as? JsonObject)?.str("requestId") else null
        val type = when (n.str("severity")) {
            "error" -> NotificationType.ERROR
            "warning" -> NotificationType.WARNING
            else -> NotificationType.INFORMATION
        }
        val group = if (name == "checkpoint" || name == "permission") "Claudestrator needs you" else "Claudestrator"
        val shown = notify(group, text, n.str("detail"), type, group) {
            for (action in actions) when (action) {
                "open" -> if (taskId != null) addAction(open("Open", taskId))
                "openPrs" -> if (prs.isNotEmpty()) addAction(NotificationAction.createSimpleExpiring("Open PRs") { prs.forEach { BrowserUtil.browse(it) } })
                // Allow is offered only for a command the notice shows whole: the core decides, and the sidecar says.
                "allow" -> if (requestId != null) addAction(NotificationAction.createSimpleExpiring("Allow") { reply(requestId, true) })
                "deny" -> if (requestId != null) addAction(NotificationAction.createSimpleExpiring("Deny") { reply(requestId, false) })
            }
        }
        if (requestId != null) {
            permissions[requestId] = shown
            shown.whenExpired { permissions.remove(requestId) }
        }
    }

    private fun reply(requestId: String, allow: Boolean) = engine.call("permissionReply", jsonOf("requestId" to requestId, "allow" to allow))

    /** The engine could not start: say why, and where to fix it. */
    fun engineProblem(problem: String?) {
        notify("Claudestrator", problem ?: "The engine could not be started.", null, NotificationType.ERROR, "Claudestrator") {
            addAction(NotificationAction.createSimpleExpiring("Open Settings") { ShowSettingsUtil.getInstance().showSettingsDialog(project, ClaudestratorConfigurable::class.java) })
        }
    }

    private fun open(title: String, taskId: String) = NotificationAction.createSimpleExpiring(title) { Dashboard.open(project, Routes.task(taskId)) }

    private fun notify(title: String, content: String, subtitle: String?, type: NotificationType, group: String, configure: Notification.() -> Unit): Notification {
        val n = NotificationGroupManager.getInstance().getNotificationGroup(group).createNotification(StringUtil.escapeXmlEntities(title), StringUtil.escapeXmlEntities(content), type)
        subtitle?.let { n.setSubtitle(StringUtil.escapeXmlEntities(it)) }
        n.configure()
        n.notify(project)
        return n
    }

    private companion object {
        val WEB = Regex("^https?://\\S+$", RegexOption.IGNORE_CASE)
    }
}
