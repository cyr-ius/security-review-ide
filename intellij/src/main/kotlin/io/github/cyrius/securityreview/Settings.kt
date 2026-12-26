package io.github.cyrius.securityreview

import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.Credentials
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage

const val SERVER_ID = "securityReview"
const val SECRET_SERVICE = "Security Review"
const val KEY_CI_TOKEN = "ciToken"
const val KEY_REFRESH_TOKEN = "refreshToken"

/** Persisted settings: no secret here, tokens live in the PasswordSafe only. */
@Service(Service.Level.APP)
@State(name = "SecurityReviewSettings", storages = [Storage("securityReview.xml")])
class SecreviewSettings : PersistentStateComponent<SecreviewSettings.State> {
    class State {
        var controllerUrl: String = ""
        var project: String = ""
        var scanOnSave: Boolean = false
        var minSeverity: String = "low"
        var refreshMinutes: Int = 10
        var fallbackBranch: String = ""
        var serverPath: String = ""
        // DEPRECATED(remove-in=1.0.0): replaced by the action "Review My Changes Before the Push (Agent)"
        var reviewOnCommit: String = "off"
    }

    private var state = State()

    override fun getState(): State = state

    override fun loadState(state: State) {
        this.state = state
    }

    fun snapshot(): ServerSettings = ServerSettings(
        controllerUrl = state.controllerUrl,
        project = state.project,
        scanOnSave = state.scanOnSave,
        minSeverity = state.minSeverity,
        refreshMinutes = state.refreshMinutes,
        fallbackBranch = state.fallbackBranch,
        serverPath = state.serverPath,
    )

    companion object {
        fun getInstance(): SecreviewSettings = ApplicationManager.getApplication().getService(SecreviewSettings::class.java)
    }
}

/** Secrets in the IDE PasswordSafe (service "Security Review"). Values are never logged. */
object Secrets {
    private fun attributes(key: String) = CredentialAttributes(SECRET_SERVICE, key)

    fun get(key: String): String? = PasswordSafe.instance.getPassword(attributes(key))?.takeIf { it.isNotEmpty() }

    /** Stores [value]; `null` or empty deletes the entry. */
    fun set(key: String, value: String?) {
        val credentials = if (value.isNullOrEmpty()) null else Credentials(key, value)
        PasswordSafe.instance.set(attributes(key), credentials)
    }
}
