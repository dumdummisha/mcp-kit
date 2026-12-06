// Antigravity drops a tool whose mcp_<server>_<tool> fails ^[a-zA-Z0-9_-]{1,64}$ and Gemini CLI truncates names over 63
// characters; holding the longer mcp__<server>__<tool> form Claude Code and Codex build to 63 covers every client.
export const MAX_FULL_TOOL_NAME_LENGTH = 63

// A dot drops the tool in Antigravity and is rewritten in the other clients; Codex rewrites a hyphen too.
const TOOL_NAME = /^[a-z0-9_]+$/u
// Gemini CLI splits a policy on the first underscore after mcp_, so a server name has none.
const SERVER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export const fullToolName = (serverName: string, toolName: string): string => `mcp__${serverName}__${toolName}`

// What is wrong with a tool's name under the naming rules every client imposes, or undefined when nothing is.
export const toolNameProblem = (serverName: string, toolName: string): string | undefined => {
  if (!SERVER_NAME.test(serverName)) {
    return `The server name ${serverName} is not lowercase letters and digits joined by single hyphens`
  }

  if (!TOOL_NAME.test(toolName)) {
    return `The tool name ${toolName} is not lowercase [a-z0-9_]`
  }

  const fullName = fullToolName(serverName, toolName)

  if (fullName.length > MAX_FULL_TOOL_NAME_LENGTH) {
    return `${fullName} is ${fullName.length} characters, more than ${MAX_FULL_TOOL_NAME_LENGTH}`
  }

  return undefined
}
