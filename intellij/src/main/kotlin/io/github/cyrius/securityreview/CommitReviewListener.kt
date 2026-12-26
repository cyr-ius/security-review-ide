package io.github.cyrius.securityreview

import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.Project
import git4idea.repo.GitRepository
import git4idea.repo.GitRepositoryChangeListener
import java.awt.datatransfer.StringSelection
import java.io.File
import java.util.concurrent.ConcurrentHashMap

// DEPRECATED(remove-in=1.0.0): this file and securityReview-git.xml, with State.reviewOnCommit
/**
 * After a commit (made in the IDE or in a terminal), offers to copy the review prompt for the coding
 * agent. Loaded only with the Git plugin (`securityReview-git.xml`). IntelliJ has no stable API to
 * drive an agent, so the prompt goes to the clipboard.
 */
class CommitReviewListener(private val project: Project) : GitRepositoryChangeListener {
    /** Last commit seen per repository root; the first event of a root only records it. */
    private val seen = ConcurrentHashMap<String, String>()

    override fun repositoryChanged(repository: GitRepository) {
        val mode = SecreviewSettings.getInstance().state.reviewOnCommit
        val reflog = File(repository.root.path, ".git/logs/HEAD")
        val sha = runCatching { if (reflog.isFile) CommitReview.commitFromReflog(reflog.readText()) else null }
            .getOrNull() ?: return
        val previous = seen.put(repository.root.path, sha)
        if (previous == null || previous == sha || mode == "off") return
        val prompt = CommitReview.prompt(sha, SecreviewSettings.getInstance().state.project)
        val group = NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
        if (mode == "auto") {
            copy(prompt)
            group.createNotification(
                "Security review of commit ${sha.take(12)}: prompt copied, paste it in your coding agent.",
                NotificationType.INFORMATION,
            ).notify(project)
            return
        }
        group.createNotification("Review commit ${sha.take(12)} with your coding agent?", NotificationType.INFORMATION)
            .addAction(NotificationAction.createSimpleExpiring("Copy review prompt") { copy(prompt) })
            .notify(project)
    }

    /** The listener runs on a background thread: the clipboard is written on the EDT. */
    private fun copy(prompt: String) = ApplicationManager.getApplication().invokeLater {
        CopyPasteManager.getInstance().setContents(StringSelection(prompt))
    }
}
