# ECC integration in Keel

Keel integrates the upstream Everything Claude Code (ECC) content library without replacing Keel's Python runtime, permission evaluator, tool registry, provider adapters, MCP client, hooks, or desktop identity.

## Pinned upstream

- Repository: https://github.com/affaan-m/ECC
- Pinned commit: 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- License: upstream MIT license, preserved in vendor/ecc/LICENSE
- Import method: Git submodule at keel/vendor/ecc

After cloning Keel, initialise the pinned upstream content before running tests or building the desktop sidecar:

    git submodule update --init --recursive

## What is integrated

- **Skills:** upstream skills are discovered in Keel's Skills Manager. They are labelled as ECC content, cannot be removed from the bundled library, are untrusted, and start disabled. A user must explicitly enable an individual skill before Keel can select it for a prompt.
- **Commands:** upstream Markdown command templates are listed with Keel's existing built-in, project, and user commands. Keel renders them as prompt text; it does not run shell code from a command file.
- **Agent templates and reference assets:** the desktop Capability Hub offers a read-only catalog for agents, commands, skills, rules, hooks, contexts, workflows, integrations, plugins, manifests, and MCP configuration examples. Tool and model hints remain informational; Keel does not import Claude-specific tool names or override its own tool permissions.
- **Rules, contexts, hooks, workflows, integrations, plugins, manifests, and MCP configuration examples:** these are shipped as reference assets and may be inspected through the local bridge. They are not automatically activated.
- **Desktop packaging:** the selected upstream content folders and MIT license are bundled into the Python sidecar. No ECC installer, Node installer script, or separate Rust runtime is launched by Keel.

## Trust and execution boundaries

ECC assets are upstream content and are treated as untrusted input. Keel's permission system, safety checks, tool registry, sandboxing and approvals remain authoritative. In particular:

- No upstream hook command is registered or executed automatically.
- No upstream workflow JavaScript is evaluated.
- No upstream MCP server configuration is launched automatically.
- Agent prompts are templates, not pre-authorised agents.
- ECC skills remain disabled by default and show a review warning when enabled.

## Updating ECC

Update the submodule only in a reviewed change. Review the new upstream commit, its license/provenance notices, skills, hook configuration, commands and any changed executable assets before changing the pinned gitlink. Update UPSTREAM_REVISION in src/keel/ecc.py in the same commit.

## Public website scope

This integration does not modify site/, the Vercel deployment, or the public landing/download pages.
