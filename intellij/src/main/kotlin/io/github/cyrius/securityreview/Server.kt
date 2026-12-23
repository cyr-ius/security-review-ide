package io.github.cyrius.securityreview

import com.google.gson.JsonObject
import com.intellij.execution.configurations.PathEnvironmentVariableUtil
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.vfs.VirtualFile
import com.redhat.devtools.lsp4ij.LanguageServerFactory
import com.redhat.devtools.lsp4ij.LanguageServerManager
import com.redhat.devtools.lsp4ij.ServerStatus
import com.redhat.devtools.lsp4ij.client.LanguageClientImpl
import com.redhat.devtools.lsp4ij.server.ProcessStreamConnectionProvider
import com.redhat.devtools.lsp4ij.server.StreamConnectionProvider
import org.eclipse.lsp4j.InitializeResult
import org.eclipse.lsp4j.jsonrpc.messages.Message
import org.eclipse.lsp4j.jsonrpc.messages.ResponseMessage
import org.eclipse.lsp4j.jsonrpc.services.JsonNotification
import org.eclipse.lsp4j.services.LanguageServer
import org.eclipse.lsp4j.jsonrpc.services.JsonRequest
import java.util.concurrent.CompletableFuture

private val LOG = Logger.getInstance("io.github.cyrius.securityreview")

class SecreviewServerFactory : LanguageServerFactory {
    override fun createConnectionProvider(project: Project): StreamConnectionProvider = SecreviewConnectionProvider(project)

    override fun createLanguageClient(project: Project): LanguageClientImpl = SecreviewLanguageClient(project)

    override fun getServerInterface(): Class<out LanguageServer> = SecreviewServerApi::class.java
}

/** Requests of the contract sent by the plugin to the server. */
interface SecreviewServerApi : LanguageServer {
    /** Open findings read by the last refresh, for the Security Review tool window. */
    @JsonRequest("secreview/findings")
    fun findings(): CompletableFuture<JsonObject>

    /** The sign-in secret changed in another project: the server reads it again. */
    @JsonNotification("secreview/secretChanged")
    fun secretChanged(params: JsonObject)
}

/** Starts `security-review-ci lsp`; tokens go through the process environment only. */
class SecreviewConnectionProvider(private val project: Project) : ProcessStreamConnectionProvider() {
    private val settings = SecreviewSettings.getInstance().snapshot()

    init {
        commands = ServerCommand.resolve(settings.serverPath, settings.controllerUrl) {
            PathEnvironmentVariableUtil.findExecutableInPathOnAnyOS(it)?.absolutePath
        }
        isIncludeSystemEnvironmentVariables = true
        userEnvironmentVariables = serverEnvironment(Secrets.get(KEY_CI_TOKEN), Secrets.get(KEY_REFRESH_TOKEN))
    }

    override fun getInitializationOptions(rootUri: VirtualFile?): Any = initializationOptions(settings)

    /** Reads `serverInfo.version` from the response to `initialize` and checks the minimum version. */
    override fun handleMessage(message: Message, server: LanguageServer?, rootUri: VirtualFile?) {
        val result = (message as? ResponseMessage)?.result as? InitializeResult ?: return
        result.serverInfo?.version?.let { checkServerVersion(project, it) }
    }
}

/** Handles the contract's custom messages: `secreview/status`, `secreview/storeSecret` and `secreview/readSecret`. */
class SecreviewLanguageClient(project: Project) : LanguageClientImpl(project) {
    @JsonNotification("secreview/status")
    fun status(params: JsonObject) {
        val status = StatusParser.parse(params)
        SecreviewStatusService.getInstance(project).update(status)
    }

    @JsonRequest("secreview/storeSecret")
    fun storeSecret(params: JsonObject): CompletableFuture<Any?> {
        val stored = SecretRequests.store(params) { Secrets.set(KEY_REFRESH_TOKEN, it) }
        if (stored) {
            notifyOtherProjects()
        } else {
            LOG.warn("secreview/storeSecret: unsupported name or value too long, ignored")
        }
        return CompletableFuture.completedFuture(null)
    }

    /** The secret as it is now in the PasswordSafe, null when signed out. */
    @JsonRequest("secreview/readSecret")
    fun readSecret(params: JsonObject): CompletableFuture<Any?> = try {
        CompletableFuture.completedFuture(SecretRequests.read(params) { Secrets.get(KEY_REFRESH_TOKEN) })
    } catch (e: IllegalArgumentException) {
        CompletableFuture.failedFuture(e)
    }

    /**
     * Tells the running servers of the other open projects that the sign-in changed: they read the
     * PasswordSafe again. The notification never holds the secret.
     */
    private fun notifyOtherProjects() {
        for (other in ProjectManager.getInstance().openProjects) {
            if (other == project || other.isDisposed) continue
            val manager = LanguageServerManager.getInstance(other)
            if (manager.getServerStatus(SERVER_ID) != ServerStatus.started) continue
            manager.getLanguageServer(SERVER_ID).thenAccept { item ->
                (item?.server as? SecreviewServerApi)?.secretChanged(JsonObject())
            }.exceptionally {
                LOG.warn("secreview/secretChanged failed: ${it.javaClass.simpleName}")
                null
            }
        }
    }

    override fun handleServerStatusChanged(serverStatus: ServerStatus) {
        super.handleServerStatusChanged(serverStatus)
        if (serverStatus == ServerStatus.stopped || serverStatus == ServerStatus.stopping) {
            SecreviewStatusService.getInstance(project).update(null)
        }
    }
}

/**
 * Requests of the server on the sign-in secret, shared by the projects of the IDE. Only this
 * secret is served, never the `ci` token.
 */
object SecretRequests {
    const val MAX_SECRET_LENGTH = 16_384

    private fun isSignIn(params: JsonObject): Boolean =
        params.get("name")?.takeIf { it.isJsonPrimitive }?.asString == KEY_REFRESH_TOKEN

    /** `secreview/storeSecret`: false when refused; a null value erases the secret. */
    fun store(params: JsonObject, set: (String?) -> Unit): Boolean {
        if (!isSignIn(params)) return false
        val value = params.get("value")?.takeIf { it.isJsonPrimitive }?.asString
        if (value != null && value.length > MAX_SECRET_LENGTH) return false
        set(value)
        return true
    }

    /** `secreview/readSecret`: an error for another name, as null would mean "signed out". */
    fun read(params: JsonObject, get: () -> String?): String? {
        require(isSignIn(params)) { "Unsupported secret name" }
        return get()
    }
}

object StatusParser {
    fun parse(json: JsonObject): SecreviewStatus {
        fun str(o: JsonObject, k: String) = o.get(k)?.takeIf { it.isJsonPrimitive }?.asString
        fun int(o: JsonObject, k: String) = o.get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asInt
        fun bool(o: JsonObject, k: String) = o.get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }?.asBoolean
        val gate = json.get("gate")?.takeIf { it.isJsonObject }?.asJsonObject
        val review = json.get("codebaseReview")?.takeIf { it.isJsonObject }?.asJsonObject
        val newCode = json.get("newCode")?.takeIf { it.isJsonObject }?.asJsonObject
        val reasons = review?.get("reasons")?.takeIf { it.isJsonArray }?.asJsonArray
            ?.mapNotNull { r -> r.takeIf { it.isJsonPrimitive }?.asString } ?: emptyList()
        return SecreviewStatus(
            project = str(json, "project"),
            branch = str(json, "branch"),
            shownBranch = str(json, "shownBranch"),
            baseBranch = str(json, "baseBranch"),
            baseSource = str(json, "baseSource"),
            inheritedFindings = int(json, "inheritedFindings"),
            fixedOnBranch = int(json, "fixedOnBranch"),
            hiddenFindings = int(json, "hiddenFindings"),
            findings = int(json, "findings"),
            gatePassed = gate?.let { bool(it, "passed") },
            gateFailOn = gate?.let { str(it, "failOn") },
            gateBlocking = gate?.let { int(it, "blocking") },
            authenticated = bool(json, "authenticated"),
            error = str(json, "error"),
            codebaseReviewDue = review?.let { bool(it, "due") },
            codebaseReviewReasons = reasons,
            codebaseReviewLastAt = review?.let { str(it, "lastReviewAt") },
            newCodePassed = newCode?.let { bool(it, "passed") },
            newCodeHead = newCode?.let { str(it, "headCommit") },
            newCodeBlocking = newCode?.let { int(it, "blocking") },
            newCodeNew = newCode?.let { int(it, "new") },
            newCodeExisting = newCode?.let { int(it, "existing") },
            newCodeIndeterminate = newCode?.let { int(it, "indeterminate") },
            newCodeFallback = newCode?.let { bool(it, "baseFallback") } == true,
            summaryCode = counts(json, "code"),
            summaryDependency = counts(json, "dependency"),
        )
    }

    /** Counts by severity of a group of `summary`, null when the server does not send it. */
    private fun counts(json: JsonObject, group: String): Map<String, Int>? {
        val summary = json.get("summary")?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
        val counts = summary.get(group)?.takeIf { it.isJsonObject }?.asJsonObject ?: return emptyMap()
        return counts.entrySet().mapNotNull { (severity, value) ->
            value.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.let { severity to it.asInt }
        }.toMap()
    }

    /** Branch whose findings `secreview/findings` lists (empty when the server does not send it). */
    fun shownBranch(json: JsonObject): String =
        json.get("shownBranch")?.takeIf { it.isJsonPrimitive }?.asString ?: ""

    /** Project of the answer to `secreview/findings` (empty when not sent). */
    fun listedProject(json: JsonObject): String =
        json.get("project")?.takeIf { it.isJsonPrimitive }?.asString ?: ""

    /** Base branch of the answer to `secreview/findings` (empty when none or not sent). */
    fun baseBranch(json: JsonObject): String =
        json.get("baseBranch")?.takeIf { it.isJsonPrimitive }?.asString ?: ""

    /** Findings of the answer to `secreview/findings`. */
    fun findings(json: JsonObject): List<ListedFinding> {
        fun str(o: JsonObject, k: String) = o.get(k)?.takeIf { it.isJsonPrimitive }?.asString
        fun int(o: JsonObject, k: String) = o.get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asInt
        val items = json.get("findings")?.takeIf { it.isJsonArray }?.asJsonArray ?: return emptyList()
        return items.filter { it.isJsonObject }.map { it.asJsonObject }.map { o ->
            ListedFinding(
                id = int(o, "id"),
                title = str(o, "title") ?: "",
                severity = str(o, "severity") ?: "medium",
                category = str(o, "category") ?: "code",
                ruleId = str(o, "ruleId") ?: "",
                file = str(o, "file"),
                line = int(o, "line"),
                uri = str(o, "uri"),
                url = str(o, "url"),
                description = str(o, "description"),
                evidence = str(o, "evidence"),
                recommendation = str(o, "recommendation"),
                cwe = str(o, "cwe"),
                owasp = str(o, "owasp"),
                reportId = int(o, "reportId"),
                branch = str(o, "branch"),
                inherited = o.get("inherited")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }?.asBoolean ?: false,
                fixedOnBranchAt = str(o, "fixedOnBranchAt"),
            )
        }
    }
}

/** Runs a contract command (`workspace/executeCommand`) on the server of [project]. */
object ServerCommands {
    const val REFRESH = "secreview.refresh"
    const val SCAN_FILE = "secreview.scanFile"
    const val SIGN_IN = "secreview.signIn"
    const val SIGN_OUT = "secreview.signOut"

    fun execute(project: Project, command: String, vararg args: Any) {
        val manager = LanguageServerManager.getInstance(project)
        manager.start(SERVER_ID, LanguageServerManager.StartOptions().setForceStart(true))
        manager.getLanguageServer(SERVER_ID).thenAccept { item ->
            item?.server?.workspaceService?.executeCommand(
                org.eclipse.lsp4j.ExecuteCommandParams(command, args.toList()),
            )
        }.exceptionally {
            LOG.warn("Command $command failed: ${it.javaClass.simpleName}")
            null
        }
    }
}
