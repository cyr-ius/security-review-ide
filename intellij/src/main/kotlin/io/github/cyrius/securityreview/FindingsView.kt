package io.github.cyrius.securityreview

import com.intellij.ide.BrowserUtil
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.DefaultActionGroup
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.SimpleToolWindowPanel
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.DoubleClickListener
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.treeStructure.Tree
import com.redhat.devtools.lsp4ij.LanguageServerManager
import java.awt.event.KeyAdapter
import java.awt.event.KeyEvent
import java.awt.event.MouseEvent
import javax.swing.tree.DefaultMutableTreeNode
import javax.swing.tree.DefaultTreeModel
import javax.swing.tree.TreePath

/** Open findings of the shown branch, read with `secreview/findings` after each status. */
@Service(Service.Level.PROJECT)
class FindingsService(private val project: Project) {
    @Volatile
    var findings: List<ListedFinding> = emptyList()
        private set

    private val listeners = mutableListOf<() -> Unit>()

    fun onChange(listener: () -> Unit) {
        synchronized(listeners) { listeners.add(listener) }
    }

    /** Reads the findings again; a server without the request leaves the view empty. */
    fun load() {
        LanguageServerManager.getInstance(project).getLanguageServer(SERVER_ID).thenAccept { item ->
            val api = item?.server as? SecreviewServerApi ?: return@thenAccept
            api.findings().thenAccept { json ->
                findings = StatusParser.findings(json)
                val current = synchronized(listeners) { listeners.toList() }
                ApplicationManager.getApplication().invokeLater { current.forEach { it() } }
            }.exceptionally {
                LOG_VIEW.info("Findings view unavailable (security-review-ci 14.5.0 or later): ${it.javaClass.simpleName}")
                null
            }
        }
    }

    companion object {
        fun getInstance(project: Project): FindingsService = project.getService(FindingsService::class.java)
    }
}

/** Place of the toolbar of the Security Review tool window. */
const val FINDINGS_TOOLBAR = "SecurityReviewFindings"

private val LOG_VIEW = com.intellij.openapi.diagnostic.Logger.getInstance("io.github.cyrius.securityreview.view")

/** Tool window "Security Review": the findings by group (Code, Dependencies), then severity. */
class FindingsToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val root = DefaultMutableTreeNode("Security Review")
        val model = DefaultTreeModel(root)
        val tree = Tree(model).apply { isRootVisible = false }
        val panel = SimpleToolWindowPanel(true, true)
        val actions = DefaultActionGroup(
            listOfNotNull(
                ActionManager.getInstance().getAction("SecurityReview.Refresh"),
                ActionManager.getInstance().getAction("SecurityReview.ReviewDependencies"),
            ),
        )
        val toolbar = ActionManager.getInstance().createActionToolbar(FINDINGS_TOOLBAR, actions, true)
        toolbar.targetComponent = panel
        panel.toolbar = toolbar.component
        panel.setContent(JBScrollPane(tree))

        val service = FindingsService.getInstance(project)
        fun rebuild() {
            root.removeAllChildren()
            for ((label, severities) in Findings.group(service.findings)) {
                val groupNode = DefaultMutableTreeNode("$label (${severities.sumOf { it.second.size }})")
                for ((severity, findings) in severities) {
                    val severityNode = DefaultMutableTreeNode("${severity.replaceFirstChar { it.uppercase() }} (${findings.size})")
                    findings.forEach { severityNode.add(DefaultMutableTreeNode(it)) }
                    groupNode.add(severityNode)
                }
                root.add(groupNode)
            }
            model.reload()
            for (i in 0 until root.childCount) tree.expandPath(TreePath(arrayOf(root, root.getChildAt(i))))
        }
        service.onChange(::rebuild)
        rebuild()

        fun openSelected() {
            val node = tree.lastSelectedPathComponent as? DefaultMutableTreeNode ?: return
            val finding = node.userObject as? ListedFinding ?: return
            open(project, finding)
        }
        object : DoubleClickListener() {
            override fun onDoubleClick(event: MouseEvent): Boolean {
                openSelected()
                return true
            }
        }.installOn(tree)
        tree.addKeyListener(object : KeyAdapter() {
            override fun keyPressed(e: KeyEvent) {
                if (e.keyCode == KeyEvent.VK_ENTER) openSelected()
            }
        })

        toolWindow.contentManager.addContent(ContentFactory.getInstance().createContent(panel, "", false))
        service.load()
    }

    /** Opens the local file at the line of the finding, else its page on the Controller server. */
    private fun open(project: Project, finding: ListedFinding) {
        val file = finding.uri?.takeIf { it.startsWith("file:") }?.let { VirtualFileManager.getInstance().findFileByUrl(it) }
        if (file != null) {
            OpenFileDescriptor(project, file, maxOf(0, (finding.line ?: 1) - 1), 0).navigate(true)
            return
        }
        val link = Findings.link(finding.url, SecreviewSettings.getInstance().state.controllerUrl)
        if (link != null) {
            BrowserUtil.browse(link)
        } else {
            NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
                .createNotification("Security Review: this finding has no local file nor page to open.", NotificationType.INFORMATION)
                .notify(project)
        }
    }
}
