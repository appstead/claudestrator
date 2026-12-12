package io.github.yuriibondar.claudestrator.settings

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.Project

private val LOG = logger<SettingsBridge>()

/**
 * The settings as the engine reads them: a flat map keyed like VS Code's configuration (`claudestrator.claudePath`),
 * which is what the engine's own code asks for. Those this plugin's Settings page shows have fields of their own; every
 * other `claudestrator.*` one the engine writes is kept too, as it wrote it, so none lives only in the sidecar.
 */
object SettingsBridge {
    fun snapshot(project: Project): Map<String, Any> {
        val s = ClaudestratorSettings.get()
        val other = s.other.mapNotNull { (k, v) -> runCatching { k to JsonParser.parseString(v) }.getOrNull() }.toMap()
        return other + mapOf(
            "claudestrator.claudePath" to s.claudePath,
            "claudestrator.claudeConfigDir" to s.claudeConfigDir,
            "claudestrator.settingSources" to s.settingSources.toList(),
            "claudestrator.askPermissions" to s.askPermissions,
            "claudestrator.background" to s.background,
            "claudestrator.notifications" to s.notifications,
            "claudestrator.workspaceFolder" to WorkspaceSettings.get(project).workspaceFolder,
            "claudestrator.atlassian.site" to s.atlassianSite,
            "claudestrator.atlassian.email" to s.atlassianEmail,
        )
    }

    /** The engine changed a setting (it does when you pick an account or a workspace in the dashboard). */
    fun apply(project: Project, key: String, value: JsonElement) {
        val s = ClaudestratorSettings.get()
        val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.asString ?: ""
        when (key) {
            "claudestrator.claudePath" -> s.claudePath = text
            "claudestrator.claudeConfigDir" -> s.claudeConfigDir = text
            "claudestrator.settingSources" -> s.settingSources = (value as? JsonArray)?.map { it.asString }?.filter { it in ClaudestratorSettings.SETTING_SOURCES }?.toMutableList() ?: s.settingSources
            "claudestrator.askPermissions" -> s.askPermissions = (value as? JsonPrimitive)?.takeIf { it.isBoolean }?.asBoolean ?: s.askPermissions
            "claudestrator.background" -> s.background = (value as? JsonPrimitive)?.takeIf { it.isBoolean }?.asBoolean ?: s.background
            "claudestrator.notifications" -> if (text in ClaudestratorSettings.NOTIFICATIONS) s.notifications = text
            "claudestrator.workspaceFolder" -> WorkspaceSettings.get(project).workspaceFolder = text
            "claudestrator.atlassian.site" -> s.atlassianSite = text
            "claudestrator.atlassian.email" -> s.atlassianEmail = text
            else -> when {
                !key.startsWith(ClaudestratorSettings.PREFIX) -> LOG.warn("The engine wrote a setting that is not Claudestrator's: $key")
                value.isJsonNull -> s.other.remove(key)
                else -> s.other[key] = value.toString()
            }
        }
    }
}
