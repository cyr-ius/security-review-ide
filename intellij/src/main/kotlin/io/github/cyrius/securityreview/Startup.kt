package io.github.cyrius.securityreview

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.redhat.devtools.lsp4ij.LanguageServerManager

/** Starts the server at project opening when a token and a valid Controller server URL are configured. */
class SecreviewStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        val settings = SecreviewSettings.getInstance().snapshot()
        if (UrlRules.validationError(settings.controllerUrl) != null || Secrets.get(KEY_CI_TOKEN) == null) return
        LanguageServerManager.getInstance(project).start(SERVER_ID, LanguageServerManager.StartOptions().setForceStart(true))
    }
}
