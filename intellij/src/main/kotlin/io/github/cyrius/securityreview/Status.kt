package io.github.cyrius.securityreview

import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.components.Service
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.StatusBarWidget
import com.intellij.openapi.wm.StatusBarWidgetFactory
import com.intellij.openapi.wm.WindowManager
import com.intellij.util.Consumer
import java.awt.event.MouseEvent

const val WIDGET_ID = "SecurityReviewStatus"

/** Last `secreview/status` received for a project. */
@Service(Service.Level.PROJECT)
class SecreviewStatusService(private val project: Project) {
    @Volatile
    var status: SecreviewStatus? = null
        private set

    /** Projects whose due codebase review was already notified in this session. */
    private val dueNotified = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    fun update(value: SecreviewStatus?) {
        status = value
        WindowManager.getInstance().getStatusBar(project)?.updateWidget(WIDGET_ID)
        if (value != null) FindingsService.getInstance(project).load()
        val line = value?.codebaseReviewLine() ?: return
        if (!dueNotified.add(value.project ?: "")) return
        NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
            .createNotification("Security Review: $line.", NotificationType.INFORMATION)
            .addAction(
                NotificationAction.createSimpleExpiring("Review the whole codebase") {
                    ReviewCodebaseAction.confirmAndRequest(project)
                },
            )
            .notify(project)
    }

    companion object {
        fun getInstance(project: Project): SecreviewStatusService = project.getService(SecreviewStatusService::class.java)
    }
}

class SecreviewStatusWidgetFactory : StatusBarWidgetFactory {
    override fun getId(): String = WIDGET_ID

    override fun getDisplayName(): String = "Security Review"

    override fun isAvailable(project: Project): Boolean = true

    override fun createWidget(project: Project): StatusBarWidget = SecreviewStatusWidget(project)

    override fun canBeEnabledOn(statusBar: StatusBar): Boolean = true
}

class SecreviewStatusWidget(private val project: Project) : StatusBarWidget, StatusBarWidget.TextPresentation {
    override fun ID(): String = WIDGET_ID

    override fun getPresentation(): StatusBarWidget.WidgetPresentation = this

    override fun getText(): String = SecreviewStatusService.getInstance(project).status?.text() ?: "secreview"

    override fun getTooltipText(): String =
        SecreviewStatusService.getInstance(project).status?.tooltip() ?: "Security Review: no status yet\nClick to refresh"

    override fun getAlignment(): Float = 0.5f

    override fun getClickConsumer(): Consumer<MouseEvent> = Consumer { ServerCommands.execute(project, ServerCommands.REFRESH) }
}

/** Notifies when the server [version] is older than [MIN_SERVER_VERSION]. */
fun checkServerVersion(project: Project, version: String) {
    if (!Versions.isOlder(version)) return
    NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
        .createNotification(
            "Security Review",
            "security-review-ci $version is older than the minimum supported version $MIN_SERVER_VERSION. " +
                "Update it (for example: uv tool upgrade security-review-ci).",
            NotificationType.WARNING,
        )
        .notify(project)
}
