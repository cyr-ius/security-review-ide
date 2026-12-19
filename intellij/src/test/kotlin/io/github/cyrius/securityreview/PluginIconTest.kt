package io.github.cyrius.securityreview

import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class PluginIconTest {
    @Test
    fun pluginIconIsA40x40Svg() {
        val stream = assertNotNull(javaClass.getResourceAsStream("/META-INF/pluginIcon.svg"))
        val svg = stream.bufferedReader().use { it.readText() }
        assertTrue(svg.startsWith("<svg"))
        assertTrue("width=\"40\"" in svg && "height=\"40\"" in svg)
    }
}
