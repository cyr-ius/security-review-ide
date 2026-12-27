plugins {
    kotlin("jvm") version "2.5.0"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "io.github.cyrius"

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        intellijIdea("2025.3")
        // LSP client, installed from the Marketplace (works on Community and Ultimate).
        plugin("com.redhat.devtools.lsp4ij:0.31.0")
        // Optional: review prompt of each new commit (securityReview-git.xml).
        bundledPlugin("Git4Idea")
        pluginVerifier()
    }
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher:6.1.3")
    testRuntimeOnly("junit:junit:4.13.2") // the platform test runtime loads org.junit.rules.TestRule
}

kotlin {
    jvmToolchain(21)
}

intellijPlatform {
    pluginConfiguration {
        id = "io.github.cyrius.securityreview"
        name = "Security Review"
        version = project.version.toString()
        vendor {
            name = "cyr-ius"
            url = "https://github.com/sec-review/security-review-ide"
        }
        ideaVersion {
            sinceBuild = "253"
            untilBuild = provider { null }
        }
    }
    publishing {
        token = providers.environmentVariable("JETBRAINS_MARKETPLACE_TOKEN")
    }
    pluginVerification {
        ides {
            create("IU", "2025.3")
        }
    }
}

tasks {
    test {
        useJUnitPlatform()
        systemProperty("java.awt.headless", "true")
    }
}
