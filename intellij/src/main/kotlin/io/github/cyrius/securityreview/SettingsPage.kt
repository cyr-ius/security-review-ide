package io.github.cyrius.securityreview

import com.intellij.openapi.options.BoundConfigurable
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.ui.DialogPanel
import com.intellij.ui.components.JBPasswordField
import com.intellij.ui.dsl.builder.AlignX
import com.intellij.ui.dsl.builder.bindIntText
import com.intellij.ui.dsl.builder.bindItem
import com.intellij.ui.dsl.builder.bindSelected
import com.intellij.ui.dsl.builder.bindText
import com.intellij.ui.dsl.builder.panel
import com.intellij.ui.dsl.builder.COLUMNS_MEDIUM
import com.intellij.ui.dsl.builder.columns
import com.redhat.devtools.lsp4ij.LanguageServerManager

/** Tools > Security Review. The token is written to the PasswordSafe only. */
class SecreviewConfigurable : BoundConfigurable("Security Review") {
    private val tokenField = JBPasswordField()
    private var clearToken = false

    override fun createPanel(): DialogPanel {
        val s = SecreviewSettings.getInstance().state
        return panel {
            row("Controller server URL:") {
                textField().bindText(s::controllerUrl).columns(COLUMNS_MEDIUM).align(AlignX.FILL)
                    .comment("HTTPS required, except for a loopback address.")
                    .validationOnInput { field ->
                        field.text.takeIf { it.isNotBlank() }?.let { UrlRules.validationError(it) }?.let { error(it) }
                    }
            }
            row("CI token:") {
                cell(tokenField).columns(COLUMNS_MEDIUM).align(AlignX.FILL)
                    .comment("Stored in the IDE password safe. Leave empty to keep the current token.")
                checkBox("Remove the stored token").onChanged { clearToken = it.isSelected }
            }
            row("Project:") {
                textField().bindText(s::project).columns(COLUMNS_MEDIUM)
                    .comment("Default: the repository name.")
            }
            row("Scan on save:") { checkBox("Scan the file on save").bindSelected(s::scanOnSave) }
            row("Minimum severity:") {
                comboBox(SEVERITIES).bindItem({ s.minSeverity }, { s.minSeverity = it ?: "low" })
            }
            row("Refresh every (minutes):") {
                intTextField(1..1440).bindIntText(s::refreshMinutes)
            }
            row("Base branches:") {
                textField().bindText(s::fallbackBranch).columns(COLUMNS_MEDIUM)
                    .comment("Base branches to inherit findings from, comma separated, in order of preference; empty: detected from the git history.")
            }
            // DEPRECATED(remove-in=1.0.0): this row, with State.reviewOnCommit
            row("Review each commit (deprecated):") {
                comboBox(REVIEW_ON_COMMIT).bindItem({ s.reviewOnCommit }, { s.reviewOnCommit = it ?: "off" })
                    .comment("off, ask (offer to copy the review prompt) or auto (copy it), for your coding agent. Removed in the next major version: use Tools > Security Review > Review My Changes Before the Push (Agent).")
            }
            row("Server path:") {
                textField().bindText(s::serverPath).columns(COLUMNS_MEDIUM).align(AlignX.FILL)
                    .comment("Path of security-review-ci. Default: PATH, then uvx.")
            }
        }
    }

    override fun apply() {
        super.apply()
        val typed = String(tokenField.password)
        if (clearToken) Secrets.set(KEY_CI_TOKEN, null) else if (typed.isNotEmpty()) Secrets.set(KEY_CI_TOKEN, typed)
        tokenField.text = ""
        restartServers()
    }

    override fun reset() {
        super.reset()
        tokenField.text = ""
    }

    private fun restartServers() {
        for (project in ProjectManager.getInstance().openProjects) {
            val manager = LanguageServerManager.getInstance(project)
            manager.stop(SERVER_ID)
            manager.start(SERVER_ID, LanguageServerManager.StartOptions().setForceStart(true))
        }
    }
}
