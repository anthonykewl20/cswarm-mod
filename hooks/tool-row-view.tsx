import type { ElementTable, RenderElement } from 'claude-code'

/**
 * A finished, collapsed cswarm tool row drawn like a native one (v0.1.17): the status dot, the
 * bold title, then the one-line argument in parentheses, wrapping under the title rather than
 * under a long `cswarm-mod - <tool> (MCP)(` prefix.
 */
export function renderToolRow(elements: ElementTable, title: string, summary: string, isErrored: boolean): RenderElement {
  const { Box, Text } = elements
  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text color={isErrored ? 'error' : 'success'}>●</Text>
      </Box>
      <Box flexGrow={1}>
        <Text>
          <Text bold>{title}</Text>({summary})
        </Text>
      </Box>
    </Box>
  )
}
