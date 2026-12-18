package io.github.cyrius.securityreview

import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.redhat.devtools.lsp4ij.LSPIJUtils

abstract class SecreviewAction(private val command: String) : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        ServerCommands.execute(project, command)
    }
}

class RefreshAction : SecreviewAction(ServerCommands.REFRESH)

class SignInAction : SecreviewAction(ServerCommands.SIGN_IN)

class SignOutAction : SecreviewAction(ServerCommands.SIGN_OUT)

class ScanFileAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val file = e.getData(CommonDataKeys.VIRTUAL_FILE)
        e.presentation.isEnabledAndVisible = e.project != null && file != null && !file.isDirectory
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val file = e.getData(CommonDataKeys.VIRTUAL_FILE) ?: return
        ServerCommands.execute(project, ServerCommands.SCAN_FILE, LSPIJUtils.toUri(file).toASCIIString())
    }
}
