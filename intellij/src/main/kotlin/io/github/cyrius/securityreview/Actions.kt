package io.github.cyrius.securityreview

import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.guessProjectDir
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.search.FilenameIndex
import com.intellij.psi.search.GlobalSearchScope
import com.redhat.devtools.lsp4ij.LSPIJUtils
import java.awt.datatransfer.StringSelection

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

/** Hands a review request to the coding agent: IntelliJ has no stable API for it, so the clipboard. */
object AgentPrompt {
    fun copy(project: Project, prompt: String, what: String) {
        ApplicationManager.getApplication().invokeLater {
            CopyPasteManager.getInstance().setContents(StringSelection(prompt))
            NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
                .createNotification("$what: prompt copied, paste it in your coding agent.", NotificationType.INFORMATION)
                .notify(project)
        }
    }

    /** Builds the request of [review] on [files] (paths relative to the project) and copies it. */
    fun request(project: Project, review: String, files: List<VirtualFile> = emptyList(), lines: IntRange? = null) {
        val base = project.guessProjectDir()
        val prompt = try {
            val relative = files.map { file ->
                base?.let { VfsUtilCore.getRelativePath(file, it) } ?: throw IllegalArgumentException("File outside the project")
            }
            McpReview.prompt(review, SecreviewSettings.getInstance().state.project, relative, lines)
        } catch (e: IllegalArgumentException) {
            NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
                .createNotification("Security Review: ${e.message}.", NotificationType.WARNING)
                .notify(project)
            return
        }
        val what = when (review) {
            McpReview.CODEBASE -> "Review of the whole codebase"
            McpReview.CHANGES -> "Review of the changes before the push"
            McpReview.DEPENDENCIES -> "Dependency review"
            else -> "Security review"
        }
        copy(project, prompt, what)
    }
}

/** Security review of the selected files, or of the selection of the editor. */
class ReviewFileAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val files = e.getData(CommonDataKeys.VIRTUAL_FILE_ARRAY)
        e.presentation.isEnabledAndVisible = e.project != null && !files.isNullOrEmpty() && files.none { it.isDirectory }
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val files = e.getData(CommonDataKeys.VIRTUAL_FILE_ARRAY)?.toList() ?: return
        val editor = e.getData(CommonDataKeys.EDITOR)
        var lines: IntRange? = null
        if (files.size == 1 && editor != null && editor.selectionModel.hasSelection()) {
            val document = editor.document
            val start = document.getLineNumber(editor.selectionModel.selectionStart) + 1
            val end = document.getLineNumber(editor.selectionModel.selectionEnd) + 1
            lines = start..end
        }
        AgentPrompt.request(project, McpReview.SECURITY, files, lines)
    }
}

/** Review of what a push would send, commits made by hand included. */
class ReviewChangesAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        AgentPrompt.request(e.project ?: return, McpReview.CHANGES)
    }
}

/** Dependency review of the selected manifests, else of those of the project. */
class ReviewDependenciesAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val files = e.getData(CommonDataKeys.VIRTUAL_FILE_ARRAY)
        val fromMenu = e.place == ActionPlaces.MAIN_MENU || e.place == ActionPlaces.ACTION_SEARCH ||
            e.place == FINDINGS_TOOLBAR
        e.presentation.isEnabledAndVisible = e.project != null &&
            (fromMenu || files?.any { McpReview.isDependencyFile(it.name) } == true)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        var files = e.getData(CommonDataKeys.VIRTUAL_FILE_ARRAY)?.filter { McpReview.isDependencyFile(it.name) }.orEmpty()
        if (files.isEmpty()) {
            files = ReadAction.compute<List<VirtualFile>, RuntimeException> {
                val scope = GlobalSearchScope.projectScope(project)
                McpReview.DEPENDENCY_FILES.flatMap { FilenameIndex.getVirtualFilesByName(it, scope) }
                    .sortedBy { it.path }
                    .take(McpReview.MAX_FILES)
            }
        }
        if (files.isEmpty()) {
            NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
                .createNotification("Security Review: no manifest or lockfile found in the project.", NotificationType.INFORMATION)
                .notify(project)
            return
        }
        AgentPrompt.request(project, McpReview.DEPENDENCIES, files)
    }
}

/** Review of the whole repository: long and costly, so confirmed first. */
class ReviewCodebaseAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        ReviewCodebaseAction.confirmAndRequest(project)
    }

    companion object {
        fun confirmAndRequest(project: Project) {
            val answer = Messages.showYesNoDialog(
                project,
                "Review the whole repository with the coding agent? It scans and reads every file: it takes time and agent usage.",
                "Security Review",
                Messages.getQuestionIcon(),
            )
            if (answer == Messages.YES) AgentPrompt.request(project, McpReview.CODEBASE)
        }
    }
}
