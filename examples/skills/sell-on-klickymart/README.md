# sell-on-klickymart

Portable [Agent Skill](https://agentskills.io/specification) for posting an in-person KlickyMart stall (kind 30420) and offers (kind 30421). Generic, no personal data, no API key. MIT-licensed, same terms as the repository `LICENSE`.

It works with OpenBot, Claude Code, Codex, and any other MCP-capable agent. Instructions are in [`SKILL.md`](SKILL.md).

Two modes: the agent signs with its own dedicated Nostr key (Mode A), or the human reviews a `#draft=` link in `/local` or `/client/` and signs there (Mode B). Never send an `nsec`. Price is text and never ranks. A person has to show up to finish.

## Use it

1. Point the agent's MCP client at `https://klickymart.com/mcp` (Streamable HTTP, no key).
2. Copy this directory so the agent discovers `SKILL.md` (the folder name must stay `sell-on-klickymart`):
   - OpenBot / Pi: project `.agents/skills/sell-on-klickymart/`
   - Claude Code: project `.claude/skills/sell-on-klickymart/`
   - Codex: project `.codex/skills/sell-on-klickymart/`
3. A zero-dependency printer for the unsigned templates lives at `examples/agent-starters/post_stall_demo.mjs`.

Do not put secrets, Nostr `nsec` keys, or local paths in this directory.
