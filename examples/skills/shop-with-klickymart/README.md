# shop-with-klickymart

Portable [Agent Skill](https://agentskills.io/specification) for the KlickyMart check, shop, report loop. Generic, no personal data, no API key. MIT-licensed, same terms as the repository `LICENSE`.

It works with OpenBot, Claude Code, Codex, and any other MCP-capable agent. Instructions are in [`SKILL.md`](SKILL.md). The live tools it uses include `search_merchants` (`ready: true`, HTTPS `GET /q?ready=1`), `find_agent_native` (`verified_only: true`), and `flag_stale_checkout` (`POST /recheck-request`). `GET /agent-native.json` is verified-versus-claimed counts, not the store list. Confirm with the user before any spend and before `submit_review`. Tips never move rank.

## Use it

1. Point the agent's MCP client at `https://klickymart.com/mcp` (Streamable HTTP, no key). Plain HTTPS to `https://klickymart.com` is enough if the agent has no MCP client.
2. Copy this directory so the agent discovers `SKILL.md` (the folder name must stay `shop-with-klickymart`):
   - OpenBot / Pi: project `.agents/skills/shop-with-klickymart/`
   - Claude Code: project `.claude/skills/shop-with-klickymart/`
   - Codex: project `.codex/skills/shop-with-klickymart/`

Do not put secrets, Nostr `nsec` keys, or local paths in this directory.
