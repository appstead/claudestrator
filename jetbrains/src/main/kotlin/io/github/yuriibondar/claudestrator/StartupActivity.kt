package io.github.yuriibondar.claudestrator

import com.intellij.ide.trustedProjects.TrustedProjects
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import io.github.yuriibondar.claudestrator.engine.EngineService
import io.github.yuriibondar.claudestrator.settings.WorkspaceSettings
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.isDirectory
import kotlin.io.path.listDirectoryEntries

/**
 * Starts the engine once a trusted project that uses Claudestrator has opened, so tasks that run in the background are
 * noticed from the start: where VS Code activates the extension (a `.claudestrator/config.yaml` at the top or one level
 * down, or `.orch/tasks`), or a workspace folder chosen for it. Anywhere else it starts when you open its views.
 */
class StartupActivity : ProjectActivity {
    override suspend fun execute(project: Project) {
        val base = project.basePath?.let(Path::of) ?: return
        if (!TrustedProjects.isProjectTrusted(project) || !usesClaudestrator(base, WorkspaceSettings.get(project).workspaceFolder)) return
        EngineService.getInstance(project).ensureStarted()
    }

    private fun usesClaudestrator(base: Path, workspaceFolder: String): Boolean {
        if (workspaceFolder.isNotBlank()) return true
        if (Files.exists(base.resolve(".claudestrator/config.yaml")) || base.resolve(".orch/tasks").isDirectory()) return true
        return runCatching { base.listDirectoryEntries().any { it.isDirectory() && Files.exists(it.resolve(".claudestrator/config.yaml")) } }.getOrDefault(false)
    }
}
