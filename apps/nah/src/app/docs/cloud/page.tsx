import Link from "next/link";
import { Code, DocHeader, DocSection, DocsShell, Note } from "@/components/docs/DocsShell";
import { ArrowRight, Code2, Command, Cloud, FileCode2, Shield, Terminal } from "lucide-react";

export default function CloudDocsPage() {
  return (
    <DocsShell current="/docs/cloud">
      <DocHeader eyebrow="CLOUD / CONNECT OVER MCP" title="Connect an MCP client to nah-cloud." description="nah-cloud speaks Streamable HTTP at https://cloud.nah-ai.com/api/mcp. Auth is OAuth 2.1 authorization code flow with PKCE. Register a client, authorize your organization, exchange the code for a bearer token, then call tools from any MCP-capable client." />
      <DocSection id="register" title="1. Register an OAuth client">
        <p>
          Register an MCP client against your organization. You need a signed-in session with an
          active organization, and the client secret is shown once — copy it now.
        </p>
        <Code>{`POST https://cloud.nah-ai.com/api/mcp/oauth/client
Content-Type: application/json

{
  "client_name": "My Claude Code",
  "redirect_uris": ["http://localhost:3000/mcp/cb"]
}`}</Code>
        <p>The response returns <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">client_id</code> and <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">client_secret</code>. Store the secret; it cannot be recovered later.</p>
      </DocSection>
      <DocSection id="authorize" title="2. Authorize your organization">
        <p>
          Send the user&rsquo;s browser to the authorize endpoint. The user signs in (if needed) and
          approves the connection. nah-cloud redirects back to your registered redirect URI with a
          one-time authorization code.
        </p>
        <Code>{`GET https://cloud.nah-ai.com/api/mcp/oauth/authorize
  ?response_type=code
  &client_id=<client_id>
  &redirect_uri=<registered_redirect_uri>
  &scope=mcp
  &state=<opaque-random-state>
  &code_challenge=<base64url(sha256(verifier))>
  &code_challenge_method=S256`}</Code>
        <p>PKCE is required. <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">S256</code> is recommended; <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">plain</code> is accepted. On approval the redirect carries <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">?code=...</code>.</p>
      </DocSection>
      <DocSection id="exchange" title="3. Exchange the code for a bearer token">
        <p>
          Exchange the authorization code and client secret for an access token. The token is a nah
          organization API key — it authenticates every MCP call as the approving organization.
        </p>
        <Code>{`POST https://cloud.nah-ai.com/api/mcp/oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code
&code=<authorization_code>
&redirect_uri=<registered_redirect_uri>
&client_id=<client_id>
&client_secret=<client_secret>
&code_verifier=<original_pkce_verifier>`}</Code>
        <p>The response includes <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">access_token</code>, <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">token_type: Bearer</code>, and <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">organization_id</code>. The code is single-use and expires after 10 minutes.</p>
      </DocSection>
      <DocSection id="call" title="4. Call MCP tools">
        <p>
          Call tools at <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">https://cloud.nah-ai.com/api/mcp</code> over Streamable HTTP with <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">Authorization: Bearer &lt;access_token&gt;</code>. Echo the
          <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">mcp-session-id</code> header returned by <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">initialize</code> on every call.
        </p>
        <Code>{`curl -X POST https://cloud.nah-ai.com/api/mcp \\
  -H "content-type: application/json" \\
  -H "authorization: Bearer <access_token>" \\
  -H "mcp-session-id: <session_id>" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-14","capabilities":{},"clientInfo":{"name":"curl-demo","version":"1.0.0"}}}'`}</Code>
        <p>Tools are exposed per organization via <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">mcp_tool_exposures</code> — an org admin can disable tools such as <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">sandbox.destroy</code> so no client can call them.</p>
      </DocSection>
      <DocSection id="tools" title="Tool surface">
        <table className="w-full text-left text-xs border-collapse mt-4">
          <thead>
            <tr className="border-b border-white/[0.08] text-zinc-500 font-mono text-[9px] uppercase tracking-widest">
              <th className="pb-3 pr-4">Tool</th>
              <th className="pb-3 pr-4">What it does</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["sandbox.create", "Fork a hosted sandbox from your organization’s template."],
              ["sandbox.exec", "Run a command in a sandbox."],
              ["sandbox.files.read", "Read a file from a sandbox."],
              ["sandbox.files.write", "Write a file to a sandbox."],
              ["sandbox.files.ls", "List a directory in a sandbox."],
              ["sandbox.files.rm", "Remove a file or directory in a sandbox."],
              ["sandbox.status", "Return the current state of a sandbox."],
              ["agent.run", "Start a nah agent run in a sandbox."],
              ["agent.trace", "Read a run&rsquo;s trace and spans."],
              ["agent.cancel", "Interrupt a running agent."],
            ].map(([tool, desc]) => (
              <tr key={tool} className="border-b border-white/[0.06]">
                <td className="py-3 pr-4 font-mono text-zinc-200">{tool}</td>
                <td className="py-3 pr-4 text-zinc-500">{desc}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DocSection>
      <DocSection id="nah-cli" title="Connect with nah directly">
        <p>
          No separate MCP client needed — connect a session to cloud from the CLI. Register once,
          then connect any session.
        </p>
        <Code>{`# Register once
nah mcp connect mycloud https://cloud.nah-ai.com/api/mcp

# Connect a session
nah --mcp https://cloud.nah-ai.com/api/mcp

# Inside a session
/mcp connect https://cloud.nah-ai.com/api/mcp
/mcp tools mycloud
/mcp tool sandbox.exec '{"sandboxId":"...","command":"ls"}'`}</Code>
        <p>
          The bearer token is saved to your platform credential store — macOS Keychain, Linux Secret
          Service, or Windows DPAPI — never on the command line. A bare <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">nah</code> with no
          <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">--mcp</code> behaves exactly as before: local-only, no network.
        </p>
      </DocSection>
      <DocSection id="metering" title="Metering and spend ceilings">
        <p>
          Each tool call has a flat cost in cents. Runs stop billing when they stop, and every billed
          call is written to your organization&rsquo;s usage ledger.
        </p>
        <table className="w-full text-left text-xs border-collapse mt-4">
          <thead>
            <tr className="border-b border-white/[0.08] text-zinc-500 font-mono text-[9px] uppercase tracking-widest">
              <th className="pb-3 pr-4">Tool</th>
              <th className="pb-3 pr-4">Cost</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["sandbox.create", "$5.00"],
              ["sandbox.exec", "$0.50"],
              ["agent.run", "$10.00"],
              ["sandbox.files.*", "$0.00"],
              ["sandbox.status", "$0.00"],
              ["agent.trace", "$0.00"],
              ["agent.cancel", "$0.00"],
            ].map(([tool, cost]) => (
              <tr key={tool} className="border-b border-white/[0.06]">
                <td className="py-3 pr-4 font-mono text-zinc-200">{tool}</td>
                <td className="py-3 pr-4 text-zinc-300">{cost}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Note title="Spend ceiling">
          Set a monthly spend ceiling per organization at <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">https://cloud.nah-ai.com/api/mcp/ceiling</code>.
          Calls that would exceed the ceiling are refused before they run. <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">0</code> means unlimited.
        </Note>
      </DocSection>
      <DocSection id="security" title="Security notes">
        <ul className="space-y-3 text-zinc-500 font-mono text-[11px] leading-6">
          <li>The bearer token is an organization API key. Do not commit it; rotate via client re-registration if exposed.</li>
          <li>Tokens are bound to the approving user&rsquo;s organization — a client cannot call another org&rsquo;s tools.</li>
          <li>The authorization code is single-use and expires after 10 minutes.</li>
          <li>PKCE (<code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">code_verifier</code>) is required; public clients must use it.</li>
          <li>All tool calls are logged as traces in your org&rsquo;s dashboard and metered for billing.</li>
        </ul>
      </DocSection>
    </DocsShell>
  );
}
