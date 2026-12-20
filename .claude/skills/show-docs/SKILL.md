---
name: show-docs
description: Rebuild desk's visual docs page (specs, rules, golden paths, UAT runs, GitHub issues) and republish it to the owner's private "Desk docs" artifact. Use when the owner asks to see the docs, the plan, the specs or the issues visually, or after any change to docs/, CLAUDE.md or the issue list.
---

# Show desk's docs visually

The page is one HTML file built from the repo's own markdown and its GitHub issues. It is always published to the same private artifact, so the owner keeps one link.

- Artifact: "Desk docs", slug `ddf9488e-1f8f-4071-bf9c-a6792ac9d0d9`
- Link: https://claude.ai/artifact/UQo8wcHVosvXKEVM7HSrde

## Steps

1. From the repo root, build the page:
   ```sh
   bun scripts/docs-page.ts plan-page/docs.html
   ```
   The page lists the documents in the `docs` array of `scripts/docs-page.ts`. If a new spec or doc exists in `docs/` and isn't listed there, add it first.
2. Get the artifact's live version with `get_artifact` on the slug above. If the artifact is gone, publish a new one titled "Desk docs" with icon "book", and update this file with the new slug and link.
3. Republish with `publish_files`: the slug, `base_version` set to that version, and files `[{as: "index.html", path: "<repo>/plan-page/docs.html"}]`. If the artifact's read mode isn't `owner`, pass `shared_live`.
4. Tell the owner, in one sentence, what changed, and give the link.

## Notes

- `plan-page/` is gitignored; the built page is never committed.
- Markdown is rendered at build time from trusted repo files. Never point the builder at files from outside the repo.
- To change the look, edit `scripts/docs-page.html`, not the generated file.
