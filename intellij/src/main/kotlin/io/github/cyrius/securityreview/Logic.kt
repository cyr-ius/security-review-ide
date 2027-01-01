package io.github.cyrius.securityreview

import java.net.URI
import java.net.URISyntaxException

/** Pure logic (no IDE API): launch command, URL rules, version comparison, initialization options. */

/** Minimum version of `security-review-ci` (version of the repository `pyproject.toml`). */
const val MIN_SERVER_VERSION = "15.3.0"

const val SERVER_EXECUTABLE = "security-review-ci"

/** Hosts for which plain HTTP is accepted (loopback only). */
private val LOOPBACK_HOSTS = setOf("localhost", "::1", "[::1]")

object UrlRules {
    /**
     * Returns an error message when [url] cannot be used as the Controller server URL, `null` when it is
     * acceptable. HTTPS is required, except for a loopback host. A URL with credentials is refused.
     */
    fun validationError(url: String): String? {
        val value = url.trim()
        if (value.isEmpty()) return "The Controller server URL is empty."
        val uri = try {
            URI(value)
        } catch (_: URISyntaxException) {
            return "The Controller server URL is not a valid URL."
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host
        if (host.isNullOrEmpty() || (scheme != "https" && scheme != "http")) {
            return "The Controller server URL must be an http(s) URL with a host."
        }
        if (uri.rawUserInfo != null) {
            return "The Controller server URL must not contain credentials."
        }
        if (scheme == "http" && !isLoopback(host)) {
            return "HTTPS is required, except for a loopback address."
        }
        return null
    }

    fun isLoopback(host: String): Boolean {
        val h = host.lowercase()
        if (h in LOOPBACK_HOSTS) return true
        val parts = h.split('.')
        return parts.size == 4 && parts[0] == "127" && parts.all { p -> p.toIntOrNull()?.let { it in 0..255 } == true }
    }

    /** Controller URL without trailing slash. */
    fun normalize(url: String): String = url.trim().trimEnd('/')
}

object ServerCommand {
    /**
     * Resolves the command that starts the LSP server, always ending with `lsp`:
     * 1. [serverPath] when set;
     * 2. `security-review-ci` found on the PATH ([findOnPath] returns its full path);
     * 3. `uvx --from security-review-ci security-review-ci`, with `--find-links <controllerUrl>/api/ci-client/`
     *    when [controllerUrl] is a valid URL.
     */
    fun resolve(serverPath: String, controllerUrl: String, findOnPath: (String) -> String?): List<String> {
        val explicit = serverPath.trim()
        if (explicit.isNotEmpty()) return listOf(explicit, "lsp")
        findOnPath(SERVER_EXECUTABLE)?.takeIf { it.isNotBlank() }?.let { return listOf(it, "lsp") }
        val command = mutableListOf("uvx")
        if (controllerUrl.isNotBlank() && UrlRules.validationError(controllerUrl) == null) {
            command += listOf("--find-links", UrlRules.normalize(controllerUrl) + "/api/ci-client/")
        }
        command += listOf("--from", "security-review-ci", SERVER_EXECUTABLE, "lsp")
        return command
    }
}

object Versions {
    /** Numeric components of a version such as `14.1.0` or `14.2.0rc1` (suffix ignored). */
    fun parse(version: String): List<Int>? {
        val core = version.trim().removePrefix("v").takeWhile { it.isDigit() || it == '.' }
        val parts = core.split('.').filter { it.isNotEmpty() }.map { it.toIntOrNull() ?: return null }
        return parts.ifEmpty { null }
    }

    /** `true` when [actual] is strictly lower than [minimum]; `false` when either cannot be read. */
    fun isOlder(actual: String, minimum: String = MIN_SERVER_VERSION): Boolean {
        val a = parse(actual) ?: return false
        val m = parse(minimum) ?: return false
        for (i in 0 until maxOf(a.size, m.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = m.getOrElse(i) { 0 }
            if (x != y) return x < y
        }
        return false
    }
}

/** Plugin settings relevant to the server (no secret). */
data class ServerSettings(
    val controllerUrl: String = "",
    val project: String = "",
    val scanOnSave: Boolean = false,
    val minSeverity: String = "low",
    val refreshMinutes: Int = 10,
    val fallbackBranch: String = "",
    val serverPath: String = "",
)

val SEVERITIES = listOf("info", "low", "medium", "high", "critical")

fun normalizeFallbackBranches(input: String): String =
    input.split(",").map { it.trim() }.filter { it.isNotEmpty() }.distinct().joinToString(",")

/** `initializationOptions` per the contract; empty values are omitted so the server defaults apply. */
fun initializationOptions(s: ServerSettings): Map<String, Any> {
    val options = linkedMapOf<String, Any>()
    if (s.controllerUrl.isNotBlank()) options["controllerUrl"] = UrlRules.normalize(s.controllerUrl)
    if (s.project.isNotBlank()) options["project"] = s.project.trim()
    options["scanOnSave"] = s.scanOnSave
    options["minSeverity"] = if (s.minSeverity in SEVERITIES) s.minSeverity else "low"
    options["refreshMinutes"] = s.refreshMinutes.coerceIn(1, 1440)
    normalizeFallbackBranches(s.fallbackBranch).takeIf { it.isNotEmpty() }?.let {
        options["fallbackBranch"] = it
    }
    // The open projects share one sign-in: the server reads it before it renews the tokens.
    options["readSecret"] = true
    return options
}

/** Environment passed to the server process: tokens only here, never in argv or options. */
fun serverEnvironment(ciToken: String?, refreshToken: String?): Map<String, String> {
    val env = linkedMapOf<String, String>()
    if (!ciToken.isNullOrBlank()) env["SECREVIEW_CI_TOKEN"] = ciToken
    if (!refreshToken.isNullOrBlank()) env["SECREVIEW_IDE_REFRESH_TOKEN"] = refreshToken
    return env
}

/** Content of a `secreview/status` notification. */
data class SecreviewStatus(
    val project: String? = null,
    val branch: String? = null,
    val shownBranch: String? = null,
    /** Branch whose findings are inherited (null: none, or a server without it). */
    val baseBranch: String? = null,
    /** "auto" or "setting": how [baseBranch] was chosen. */
    val baseSource: String? = null,
    /** Shown findings that come from reports of other branches (null: server without it). */
    val inheritedFindings: Int? = null,
    /** Inherited findings that a later scan of the current branch no longer found. */
    val fixedOnBranch: Int? = null,
    /** Open findings of other branches that are not shown. */
    val hiddenFindings: Int? = null,
    val findings: Int? = null,
    val gatePassed: Boolean? = null,
    val gateFailOn: String? = null,
    val gateBlocking: Int? = null,
    val authenticated: Boolean? = null,
    val error: String? = null,
    /** A review of the whole repository is asked on the project (null: server without it). */
    val codebaseReviewDue: Boolean? = null,
    val codebaseReviewReasons: List<String> = emptyList(),
    val codebaseReviewLastAt: String? = null,
    /** Diff-aware New Code verdict of HEAD, as the pipeline applied it (null: not evaluated). */
    val newCodePassed: Boolean? = null,
    val newCodeHead: String? = null,
    val newCodeBlocking: Int? = null,
    val newCodeNew: Int? = null,
    val newCodeExisting: Int? = null,
    val newCodeIndeterminate: Int? = null,
    val newCodeFallback: Boolean = false,
    /** Every open finding by severity, code and vulnerable dependencies (null: server without it). */
    val summaryCode: Map<String, Int>? = null,
    val summaryDependency: Map<String, Int>? = null,
) {
    /** Tooltip line of a due codebase review, null when none is due. */
    fun codebaseReviewLine(): String? {
        if (codebaseReviewDue != true) return null
        val reasons = codebaseReviewReasons.mapNotNull {
            when (it) {
                "requested" -> "asked by a person"
                "interval" -> "periodic"
                else -> null
            }
        }
        val why = if (reasons.isEmpty()) "" else " (${reasons.joinToString(", ")})"
        return "Full codebase review due$why, last one: ${codebaseReviewLastAt?.take(10) ?: "never"}"
    }

    /**
     * Tooltip line of the New Code verdict of HEAD (the gate of the pre-push hook and of pull
     * requests, which the historical gate may contradict), null when HEAD was not evaluated.
     */
    fun newCodeLine(): String? {
        val passed = newCodePassed ?: return null
        val head = newCodeHead?.let { " (HEAD ${it.take(7)})" } ?: ""
        val state = if (passed) "passed" else "blocked (${newCodeBlocking ?: 0} blocking)"
        val counts = "${newCodeNew ?: 0} new, ${newCodeExisting ?: 0} existing, ${newCodeIndeterminate ?: 0} indeterminate"
        val fallback = if (newCodeFallback) ", compared with an older scanned commit" else ""
        return "New Code$head: $state, $counts$fallback"
    }

    /** Branch whose findings are shown when it is not the current one (fallback), else null. */
    val otherBranch: String?
        get() = shownBranch?.takeIf { it != branch }

    /** [baseBranch] when it is shown next to the current branch, else null. */
    val inheritedBase: String?
        get() = Findings.inheritedBase(branch, baseBranch)

    /** Tooltip lines about the inherited findings (none for a server that does not send them). */
    fun inheritanceLines(): List<String> = buildList {
        val base = inheritedBase
        val inherited = inheritedFindings?.takeIf { it > 0 } ?: 0
        if (base != null && inherited > 0) {
            val how = when (baseSource) {
                "setting" -> " (from the fallbackBranch setting)"
                "auto" -> " (detected from git history)"
                else -> ""
            }
            add("$inherited finding${if (inherited > 1) "s" else ""} inherited from $base$how")
        } else if (base != null) {
            add("Base branch: $base")
        }
        fixedOnBranch?.takeIf { it > 0 }?.let {
            add("$it probably fixed on ${branch ?: "this branch"} (no longer found by its last scan: propose them as fixed)")
        }
        hiddenFindings?.takeIf { it > 0 }?.let {
            add("$it open finding${if (it > 1) "s" else ""} of other branches not shown")
        }
    }

    /** The text names [otherBranch], so that the count is not read as the current branch's. */
    fun text(): String {
        val code = summaryCode?.let { Findings.describe(it) }
        val deps = summaryDependency?.let { Findings.describe(it) }
        val count = if (code != null && deps != null) "${code.first} \u00b7 deps ${deps.first}" else findings?.toString() ?: "?"
        val gate = when (gatePassed) {
            true -> " \u2713"
            false -> " \u2717"
            null -> ""
        }
        val from = inheritedBase?.let { " (${Findings.branchLabel(branch, it)})" } ?: otherBranch?.let { " ($it)" } ?: ""
        val due = if (codebaseReviewDue == true) " \u00b7 review due" else ""
        val newCode = when (newCodePassed) {
            true -> " \u00b7 NC \u2713"
            false -> " \u00b7 NC \u2717"
            null -> ""
        }
        return if (error != null) "secreview: !" else "secreview: $count$gate$newCode$from$due"
    }

    fun tooltip(): String = buildList {
        add("Security Review")
        project?.let { add("Project: $it") }
        branch?.let { add("Branch: $it") }
        addAll(inheritanceLines())
        otherBranch?.let {
            add("No report for branch ${branch ?: "HEAD"}: findings shown from branch $it")
            add("Lines of files changed since that report are only weak warnings")
        }
        val code = summaryCode?.let { Findings.describe(it) }
        val deps = summaryDependency?.let { Findings.describe(it) }
        if (code != null && deps != null) {
            add("Code: ${code.first}${code.second.takeIf { it.isNotEmpty() }?.let { " ($it)" } ?: ""}")
            add("Dependencies: ${deps.first}${deps.second.takeIf { it.isNotEmpty() }?.let { " ($it)" } ?: ""}")
            findings?.let { add("Shown in the editor: $it (Minimum severity, files present locally)") }
        } else {
            findings?.let { add("Open findings: $it") }
        }
        when (gatePassed) {
            true -> add("Gate: passed")
            false -> add("Gate: blocked (${gateBlocking ?: "?"} blocking, fail on ${gateFailOn ?: "?"})")
            null -> add("Gate: unknown")
        }
        newCodeLine()?.let { add(it) }
        codebaseReviewLine()?.let { add("$it: Tools > Security Review > Review the Whole Codebase") }
        if (authenticated == false) add("Not signed in")
        error?.let { add("Error: $it") }
        add("Click to refresh")
    }.joinToString("\n")
}

// DEPRECATED(remove-in=1.0.0): REVIEW_ON_COMMIT and CommitReview, with State.reviewOnCommit
val REVIEW_ON_COMMIT = listOf("off", "ask", "auto")

/** Review of a commit by the coding agent: pure parts, shared with the VS Code extension. */
object CommitReview {
    private val SHA = Regex("^[0-9a-f]{40}([0-9a-f]{24})?$")
    private val COMMIT_MESSAGE = Regex("^commit( \\((amend|initial|merge)\\))?:")
    private val PROJECT = Regex("^[A-Za-z0-9._-]{1,100}$")

    /**
     * SHA of the commit recorded by the last line of `.git/logs/HEAD` when that line is a commit
     * (`commit`, `commit (amend)`, `commit (initial)`, `commit (merge)`), `null` otherwise
     * (checkout, pull, rebase, reset...). Reflog line: `<old> <new> <who> <time> <tz>\t<message>`.
     */
    fun commitFromReflog(reflog: String): String? {
        val last = reflog.lineSequence().filter { it.isNotBlank() }.lastOrNull() ?: return null
        val tab = last.indexOf('\t')
        if (tab < 0 || !COMMIT_MESSAGE.containsMatchIn(last.substring(tab + 1))) return null
        return last.split(' ').getOrNull(1)?.takeIf { SHA.matches(it) }
    }

    /**
     * Request for the coding agent. Only the validated SHA and the project setting go in: never
     * the commit message nor any repository text, which could carry instructions for the agent.
     */
    fun prompt(sha: String, project: String): String {
        require(SHA.matches(sha)) { "Invalid commit SHA" }
        val name = project.trim().takeIf { PROJECT.matches(it) } ?: "the name of the repository"
        return "Security review of commit $sha: read the change with `git show $sha`, then follow " +
            "the `security-review` prompt of the Security Review MCP server on it (`request_project`, " +
            "`scan_code` on each changed file, `get_review_checklist`), and call `save_security_report` " +
            "once with project $name, the current branch and commit $sha."
    }
}

/** Reviews of the Security Review MCP server handed to the coding agent: shared with VS Code. */
object McpReview {
    const val SECURITY = "security-review"
    const val DEPENDENCIES = "dependency-review"
    const val CODEBASE = "codebase-review"

    /** Review of the changes to push: `security-review` prompt, without a list of files. */
    const val CHANGES = "changes"
    const val MAX_FILES = 20

    /** Manifests and lockfiles offered to the `dependency-review` prompt (file names). */
    val DEPENDENCY_FILES = setOf(
        "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
        "pyproject.toml", "uv.lock", "poetry.lock", "Pipfile", "Pipfile.lock", "requirements.txt",
        "pom.xml", "build.gradle", "build.gradle.kts", "gradle.lockfile", "go.mod", "go.sum",
        "Cargo.toml", "Cargo.lock", "composer.json", "composer.lock", "Gemfile", "Gemfile.lock",
        "packages.lock.json", "Directory.Packages.props",
    )

    private val PROJECT = Regex("^[A-Za-z0-9._-]{1,100}$")
    private val SAFE_PATH = Regex("^[\\p{L}\\p{N} ._+@()-]+(/[\\p{L}\\p{N} ._+@()-]+)*$")

    fun isDependencyFile(path: String): Boolean = path.split('/', '\\').last() in DEPENDENCY_FILES

    /**
     * Workspace-relative path checked before it goes into a request to the agent: no absolute
     * path, no `..`, no backtick, quote, newline or other character that could carry an instruction.
     */
    fun safePath(path: String): String {
        val relative = path.replace('\\', '/')
        require(
            relative.length <= 300 && SAFE_PATH.matches(relative) &&
                relative.split('/').none { it == "." || it == ".." || it.trim() != it },
        ) { "Unsupported file name for a review request" }
        return relative
    }

    /**
     * Request for the coding agent. Only the prompt name, the project setting, checked paths and
     * line numbers go in: never the content of a file (the agent reads the files itself).
     */
    fun prompt(review: String, project: String, files: List<String> = emptyList(), lines: IntRange? = null): String {
        val name = project.trim().takeIf { PROJECT.matches(it) } ?: "the name of the repository"
        val save = "and call `save_security_report` once with project $name and the current branch."
        if (review == CODEBASE) {
            // Only a review of the default branch meets a codebase review asked on the project
            return "Security review of the whole repository: follow the `codebase-review` prompt of the " +
                "Security Review MCP server (it starts with `request_project`) on the default branch " +
                "(the one `request_project` returns, else `git symbolic-ref --short " +
                "refs/remotes/origin/HEAD`), checked out up to date with its remote: ask me before " +
                "switching branch if the working tree has changes. " +
                "Call `save_security_report` once with project $name and that default branch."
        }
        if (review == CHANGES) {
            return "Security review of my changes before the push: read in depth the whole change, all " +
                "commits together (`git diff @{upstream}...HEAD`, or against the default branch without an " +
                "upstream) and what is not committed yet (`git status`, `git diff HEAD`), then follow the " +
                "`security-review` prompt of the Security Review MCP server on it (`request_project` first, " +
                "then `scan_changes`), and call `save_security_report` once with project $name, the " +
                "current branch and the commit of HEAD. Do not push."
        }
        require(review == SECURITY || review == DEPENDENCIES) { "Unknown review" }
        val checked = files.map(::safePath)
        require(checked.isNotEmpty()) { "No file to review" }
        require(checked.size <= MAX_FILES) { "At most $MAX_FILES files per review request" }
        var what = checked.joinToString(", ") { "`$it`" }
        if (lines != null && checked.size == 1) {
            val start = maxOf(1, lines.first)
            what = "lines $start-${maxOf(start, lines.last)} of $what"
        }
        return if (review == DEPENDENCIES) {
            "Dependency review of $what: follow the `dependency-review` prompt of the Security " +
                "Review MCP server on these files (`request_project` first), $save"
        } else {
            "Security review of $what: read the code, then follow the `security-review` prompt of " +
                "the Security Review MCP server on it (`request_project` first), $save"
        }
    }
}

/** An open finding of `secreview/findings`. */
data class ListedFinding(
    val id: Int? = null,
    val title: String = "",
    val severity: String = "medium",
    val category: String = "code",
    val ruleId: String = "",
    val file: String? = null,
    val line: Int? = null,
    val uri: String? = null,
    val url: String? = null,
    val description: String? = null,
    val evidence: String? = null,
    val recommendation: String? = null,
    val cwe: String? = null,
    val owasp: String? = null,
    val reportId: Int? = null,
    /** Branch of its report (null: server without it). */
    val branch: String? = null,
    /** Its report is of another branch than the current one (not a report without branch). */
    val inherited: Boolean = false,
    /** Date of the scan of the current branch that no longer found it. */
    val fixedOnBranchAt: String? = null,
) {
    /** Marks of the view: inherited from another branch, probably fixed on this one. */
    fun marks(): List<String> = buildList {
        if (inherited) add(branch?.takeIf { it.isNotBlank() }?.let { "inherited from $it" } ?: "inherited")
        if (!fixedOnBranchAt.isNullOrBlank()) add("probably fixed on this branch")
    }

    /** `app/db.py:42`, or the rule when the finding has no file. */
    fun location(): String = file?.let { f -> line?.let { "$f:$it" } ?: f } ?: ruleId

    override fun toString(): String = (listOf(title.ifBlank { ruleId.ifBlank { "Finding" } }, location()) + marks())
        .filter { it.isNotBlank() }
        .joinToString(" \u2014 ")
}

/** Summary and view of the open findings: pure parts, shared with the VS Code extension. */
object Findings {
    val SEVERITIES = listOf("critical", "high", "medium", "low", "info")

    /** [baseBranch] when it differs from the current [branch], else null. */
    fun inheritedBase(branch: String?, baseBranch: String?): String? =
        if (!branch.isNullOrBlank() && !baseBranch.isNullOrBlank() && baseBranch != branch) baseBranch else null

    /** `feat/x \u2190 dev` when the findings of a base branch are inherited, else the branch alone. */
    fun branchLabel(branch: String?, baseBranch: String?): String =
        inheritedBase(branch, baseBranch)?.let { "$branch \u2190 $it" } ?: branch.orEmpty()

    /** Total and `2 high, 6 medium` (worst first, zeros left out) of a group of the summary. */
    fun describe(counts: Map<String, Int>): Pair<Int, String> {
        val present = SEVERITIES.mapNotNull { s -> counts[s]?.takeIf { it > 0 }?.let { s to it } }
        return present.sumOf { it.second } to present.joinToString(", ") { "${it.second} ${it.first}" }
    }

    /** Findings by group ("Code", "Dependencies"), then by severity, worst first, empty severities left out. */
    fun group(findings: List<ListedFinding>): List<Pair<String, List<Pair<String, List<ListedFinding>>>>> =
        listOf("code" to "Code", "dependency" to "Dependencies").map { (group, label) ->
            val inGroup = findings.filter { (if (it.category == "dependency") "dependency" else "code") == group }
            val bySeverity = SEVERITIES.map { s ->
                s to inGroup.filter { (if (it.severity in SEVERITIES) it.severity else "medium") == s }
            }.filter { it.second.isNotEmpty() }
            label to bySeverity
        }

    private val CWE = Regex("^CWE-(\\d{1,6})$")
    private val RULE = Regex("^[A-Za-z0-9._:-]{1,60}$")
    private val PROJECT = Regex("^[A-Za-z0-9._-]{1,100}$")

    /** Text shown as is in HTML. */
    fun escapeHtml(text: String): String = text
        .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        .replace("\"", "&quot;").replace("'", "&#39;")

    /**
     * Explanation of a finding for the details panel: severity, rule, CWE (link to MITRE), OWASP,
     * why it matters, the excerpt and how to fix it. Its text is escaped; the only links are the
     * CWE one (checked) and [link], the page of the finding checked by [Findings.link].
     */
    fun detailsHtml(f: ListedFinding, link: String?): String = buildString {
        append("<html><body>")
        val head = mutableListOf("<b>${escapeHtml(f.severity.replaceFirstChar { it.uppercase() })}</b>")
        if (f.ruleId.isNotBlank()) head.add("<code>${escapeHtml(f.ruleId)}</code>")
        f.cwe?.let { CWE.matchEntire(it) }?.let {
            head.add("<a href=\"https://cwe.mitre.org/data/definitions/${it.groupValues[1]}.html\">${it.value}</a>")
        }
        f.owasp?.let { head.add(escapeHtml(it)) }
        append(head.joinToString(" \u00b7 "))
        append("<h3>${escapeHtml(f.title.ifBlank { f.ruleId.ifBlank { "Finding" } })}</h3>")
        f.location().takeIf { it.isNotBlank() }?.let { append("<p>${escapeHtml(it)}</p>") }
        f.marks().takeIf { it.isNotEmpty() }?.let { append("<p><i>${escapeHtml(it.joinToString(" \u00b7 "))}</i></p>") }
        f.description?.let { append("<p><b>Why it matters</b>: ${escapeHtml(it)}</p>") }
        f.evidence?.let { append("<p><b>Excerpt</b></p><pre>${escapeHtml(it)}</pre>") }
        f.recommendation?.let { append("<p><b>How to fix</b>: ${escapeHtml(it)}</p>") }
        link?.let { append("<p><a href=\"${escapeHtml(it)}\">Open in Security Review</a></p>") }
        append("</body></html>")
    }

    /**
     * Request for the coding agent to explain and fix a finding. Only checked ids, the rule, a
     * checked path and the line go in: never the text of the finding, which could carry
     * instructions for the agent (it reads the finding with the MCP server).
     */
    fun fixPrompt(f: ListedFinding, project: String): String {
        val id = f.id?.takeIf { it > 0 }
        val report = f.reportId?.takeIf { it > 0 }
        require(id != null && report != null) { "This finding has no id to hand to the agent" }
        val name = project.trim().takeIf { PROJECT.matches(it) } ?: "the name of the repository"
        val where = mutableListOf<String>()
        if (RULE.matches(f.ruleId)) where.add("rule `${f.ruleId}`")
        f.file?.let { file ->
            runCatching { McpReview.safePath(file) }.getOrNull()?.let { path ->
                where.add("`$path`" + (f.line?.takeIf { it > 0 }?.let { " line $it" } ?: ""))
            }
        }
        val context = if (where.isEmpty()) "" else " (${where.joinToString(", ")})"
        return "Fix finding $id of report $report of project $name$context: read it with `get_security_report` of the " +
            "Security Review MCP server (report $report), read the code, explain the issue to me, then " +
            "propose a minimal fix of the code. Do not change the status of the finding; once the fix is " +
            "in, you may propose `fixed` with `propose_finding_status`."
    }

    private val MARKDOWN_SPECIAL = Regex("""([\\`*_{}\[\]()#+\-.!|<>~])""")

    /** Text shown as is in Markdown: special characters escaped, so no link, image nor HTML. */
    fun escapeMarkdown(text: String): String = text.replace(MARKDOWN_SPECIAL, "\\\\$1")

    private fun codeBlock(text: String): String {
        val longest = Regex("`+").findAll(text).maxOfOrNull { it.value.length } ?: 0
        val fence = "`".repeat(maxOf(3, longest + 1))
        return "$fence\n$text\n$fence"
    }

    /**
     * Explanation of a finding in Markdown, as [detailsHtml]: its text is escaped; the only links
     * are the CWE one (checked) and [link], the page of the finding checked by [Findings.link].
     */
    fun detailsMarkdown(f: ListedFinding, link: String?, titleLevel: Int = 3): String {
        val head = mutableListOf("**${escapeMarkdown(f.severity.replaceFirstChar { it.uppercase() })}**")
        if (f.ruleId.isNotBlank()) head.add("`${f.ruleId.replace("`", "")}`")
        f.cwe?.let { CWE.matchEntire(it) }?.let {
            head.add("[${it.value}](https://cwe.mitre.org/data/definitions/${it.groupValues[1]}.html)")
        }
        f.owasp?.let { head.add(escapeMarkdown(it)) }
        val parts = mutableListOf(
            head.joinToString(" \u00b7 "),
            "${"#".repeat(titleLevel)} ${escapeMarkdown(f.title.ifBlank { f.ruleId.ifBlank { "Finding" } })}",
        )
        f.location().takeIf { it.isNotBlank() }?.let { parts.add(escapeMarkdown(it)) }
        f.marks().takeIf { it.isNotEmpty() }?.let { parts.add("*${escapeMarkdown(it.joinToString(" \u00b7 "))}*") }
        f.description?.let { parts.add("**Why it matters**: ${escapeMarkdown(it)}") }
        f.evidence?.let { parts.add("**Excerpt**\n\n${codeBlock(it)}") }
        f.recommendation?.let { parts.add("**How to fix**: ${escapeMarkdown(it)}") }
        link?.let { parts.add("[Open in Security Review]($it)") }
        return parts.joinToString("\n\n")
    }

    /**
     * Project named by the report: the one the language server read the findings of (the
     * setting, else the name of the repository), the setting when the server did not say it.
     */
    fun reportProject(listed: String, setting: String): String = listed.trim().ifBlank { setting }

    /**
     * Report of the open findings in Markdown: project, branch, date (UTC), a summary by group and
     * severity, then the explanation of each finding, worst first. Same layout as the VS Code one.
     */
    fun report(
        findings: List<ListedFinding>,
        project: String,
        branch: String,
        date: java.time.Instant,
        controllerUrl: String,
        baseBranch: String? = null,
    ): String {
        val cap = { s: String -> s.replaceFirstChar { it.uppercase() } }
        val groups = group(findings)
        val counts = listOf("code", "dependency").map { g ->
            findings.filter { (if (it.category == "dependency") "dependency" else "code") == g }
        }
        val stamp = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
            .withZone(java.time.ZoneOffset.UTC).format(date)
        val lines = mutableListOf(
            "# Security Review report",
            "",
            "- Project: ${project.takeIf { it.isNotBlank() }?.let(::escapeMarkdown) ?: "(name of the repository)"}",
            "- Branch: ${branch.takeIf { it.isNotBlank() }?.let { escapeMarkdown(branchLabel(it, baseBranch)) } ?: "(current)"}",
            "- Date: $stamp UTC",
            "- Open findings: ${findings.size}",
            "",
            "## Summary",
            "",
            "| Group | ${SEVERITIES.joinToString(" | ") { cap(it) }} | Total |",
            "|---|${SEVERITIES.joinToString("|") { "---:" }}|---:|",
        )
        groups.forEachIndexed { i, (label, severities) ->
            val row = SEVERITIES.map { s -> severities.firstOrNull { it.first == s }?.second?.size ?: 0 }
            lines.add("| $label | ${row.joinToString(" | ")} | ${counts[i].size} |")
        }
        groups.forEachIndexed { i, (label, severities) ->
            if (counts[i].isEmpty()) return@forEachIndexed
            lines.addAll(listOf("", "## $label (${counts[i].size})"))
            for ((severity, inSeverity) in severities) {
                lines.addAll(listOf("", "### ${cap(severity)} (${inSeverity.size})"))
                for (f in inSeverity) {
                    lines.addAll(listOf("", detailsMarkdown(f, link(f.url, controllerUrl), titleLevel = 4), "", "---"))
                }
            }
        }
        if (findings.isEmpty()) lines.addAll(listOf("", "No open finding."))
        return lines.joinToString("\n") + "\n"
    }

    /** Link of a finding the IDE may open: only a page of the configured Controller server. */
    fun link(url: String?, controllerUrl: String): String? {
        if (url.isNullOrBlank() || controllerUrl.isBlank() || UrlRules.validationError(controllerUrl) != null) return null
        val base = UrlRules.normalize(controllerUrl).removeSuffix("/ui").removeSuffix("/api/v1").removeSuffix("/api")
        return url.takeIf { it.startsWith("$base/ui/") }
    }
}
