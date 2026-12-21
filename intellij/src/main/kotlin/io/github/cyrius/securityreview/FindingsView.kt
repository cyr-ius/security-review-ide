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
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.ui.Splitter
import com.intellij.ui.DoubleClickListener
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.treeStructure.Tree
import com.redhat.devtools.lsp4ij.LanguageServerManager
import java.awt.event.KeyAdapter
import java.awt.event.KeyEvent
import java.awt.event.MouseEvent
import javax.swing.JEditorPane
import javax.swing.event.HyperlinkEvent
import javax.swing.tree.DefaultMutableTreeNode
import javax.swing.tree.DefaultTreeModel
import javax.swing.tree.TreePath

/** Open findings of the shown branch, read with `secreview/findings` after each status. */
@Service(Service.Level.PROJECT)
class FindingsService(private val project: Project) {
    @Volatile
    var findings: List<ListedFinding> = emptyList()
        private set

    /** Branch whose findings are listed. */
    @Volatile
    var shownBranch: String = ""
        private set

    /** Base branch whose findings are inherited (empty: none). */
    @Volatile
    var baseBranch: String = ""
        private set

    /** Project the language server read the findings of (empty: not sent). */
    @Volatile
    var listedProject: String = ""
        private set

    /** Finding selected in the tool window, for its Fix with the Agent button. */
    @Volatile
    var selected: ListedFinding? = null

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
                shownBranch = StatusParser.shownBranch(json)
                baseBranch = StatusParser.baseBranch(json)
                listedProject = StatusParser.listedProject(json)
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
                ActionManager.getInstance().getAction("SecurityReview.FixFinding"),
                ActionManager.getInstance().getAction("SecurityReview.ShowReport"),
            ),
        )
        val toolbar = ActionManager.getInstance().createActionToolbar(FINDINGS_TOOLBAR, actions, true)
        toolbar.targetComponent = panel
        panel.toolbar = toolbar.component
        // Explanation of the selected finding: escaped HTML, links checked before they open
        val details = JEditorPane("text/html", "").apply {
            isEditable = false
            addHyperlinkListener { event ->
                if (event.eventType == HyperlinkEvent.EventType.ACTIVATED) {
                    val target = event.description ?: return@addHyperlinkListener
                    val controller = SecreviewSettings.getInstance().state.controllerUrl
                    if (target.startsWith("https://cwe.mitre.org/") || Findings.link(target, controller) != null) {
                        BrowserUtil.browse(target)
                    }
                }
            }
        }
        val splitter = Splitter(false, 0.5f).apply {
            firstComponent = JBScrollPane(tree)
            secondComponent = JBScrollPane(details)
        }
        panel.setContent(splitter)

        val service = FindingsService.getInstance(project)
        var content: com.intellij.ui.content.Content? = null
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
            content?.displayName = Findings.branchLabel(service.shownBranch, service.baseBranch)
            for (i in 0 until root.childCount) tree.expandPath(TreePath(arrayOf(root, root.getChildAt(i))))
        }
        service.onChange(::rebuild)
        rebuild()

        tree.addTreeSelectionListener {
            val finding = (tree.lastSelectedPathComponent as? DefaultMutableTreeNode)?.userObject as? ListedFinding
            service.selected = finding
            val controller = SecreviewSettings.getInstance().state.controllerUrl
            details.text = finding?.let { Findings.detailsHtml(it, Findings.link(it.url, controller)) } ?: ""
            details.caretPosition = 0
        }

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

        val created = ContentFactory.getInstance().createContent(panel, "", false)
        content = created
        toolWindow.contentManager.addContent(created)
        created.displayName = Findings.branchLabel(service.shownBranch, service.baseBranch)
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

/** Hands the selected finding (tool window) or the finding at the caret (editor) to the coding agent. */
class FixFindingAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val project = e.project
        e.presentation.isEnabledAndVisible = project != null && target(e, project) != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val finding = target(e, project) ?: return
        val prompt = try {
            Findings.fixPrompt(finding, SecreviewSettings.getInstance().state.project)
        } catch (error: IllegalArgumentException) {
            NotificationGroupManager.getInstance().getNotificationGroup("Security Review")
                .createNotification("Security Review: ${error.message}.", NotificationType.WARNING)
                .notify(project)
            return
        }
        AgentPrompt.copy(project, prompt, "Fix of finding ${finding.id}")
    }

    private fun target(e: AnActionEvent, project: Project): ListedFinding? {
        val service = FindingsService.getInstance(project)
        if (e.place == FINDINGS_TOOLBAR) return service.selected
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return null
        val file = e.getData(CommonDataKeys.VIRTUAL_FILE) ?: return null
        val line = editor.document.getLineNumber(editor.caretModel.offset) + 1
        return service.findings.firstOrNull { f ->
            f.line == line && f.uri?.let { VirtualFileManager.getInstance().findFileByUrl(it) } == file
        }
    }
}

/**
 * Report of the open findings of the tool window, opened in an editor tab as a Markdown file
 * that lives only in memory (rendered by the Markdown plugin when it is installed).
 */
class ShowReportAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val service = FindingsService.getInstance(project)
        val settings = SecreviewSettings.getInstance().state
        val content = Findings.report(
            service.findings,
            Findings.reportProject(service.listedProject, settings.project),
            service.shownBranch,
            java.time.Instant.now(),
            settings.controllerUrl,
            service.baseBranch.ifBlank { null },
        )
        val file = com.intellij.testFramework.LightVirtualFile(REPORT_FILE_NAME, content)
        com.intellij.openapi.fileEditor.FileEditorManager.getInstance(project).openFile(file, true)
    }

    companion object {
        const val REPORT_FILE_NAME = "security-review-report.md"
    }
}
