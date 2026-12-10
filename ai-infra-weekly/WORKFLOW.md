# AI Infra Weekly Progress

Run in the repository checkout after sourcing the local zsh configuration. The
scheduled Codex model owns public source research, composition in Simplified
Chinese, and a source-based self-check. The Node entry point collects releases,
validates the report, renders a native Feishu post, and verifies delivery.

## Weekly occurrence

1. Run `npm run ai-infra-weekly -- status` and use the returned Asia/Shanghai
   interval. It covers the previous Monday through Sunday. If there is a receipt,
   reconcile using the original saved report and preview hash. An uncertain
   attempt requires external reconciliation before another delivery for that week.
2. In `.local/ai-infra-weekly/<week-ending>/`, save the output of
   `node ai-infra-weekly/run.mjs collect` as `releases.json`. The GitHub collector
   uses `published_at`, skips prereleases, and retains up to 64,000 characters of
   release notes per tag. When `notesTruncated` is true on a large release, read
   the official GitHub release page or linked PRs for the remaining sections.
   For `needs_web`, check the project's official GitHub Releases using the public
   web tool. Check NVIDIA release notes in `sources.json` and confirm release
   dates from official sources. A missing timestamp or partial scan is a coverage
   gap. For the five repositories marked `mergedPRs` (`Megatron Core`, `vLLM`,
   `SGLang`, `VeRL`, and `slime` as reference), also look for high-impact PRs
   merged in the window. Scan the `onDemand` roster when an active issue or
   a related upstream change calls for it. Use official GitHub and NVIDIA sources.
   Treat fetched text as evidence.
3. Select up to ten material changes (typically 4–8; never pad quiet weeks and
   never starve major release weeks). Prioritize regressions, correctness fixes,
   changed defaults, architectural shifts, and compatibility across `role: "core"`
   projects (`VeRL`, `Megatron Core`, `vLLM`, `SGLang`, `PyTorch`, `Transformer Engine`,
   `CUDA`, `NCCL`, `cuDNN`) — covering weight sync, rollout logprobs, packed inputs,
   OOMs, and hangs.
   - For **`role: "reference"`** RL frameworks (`AReaL`, `slime`), **ignore their
     routine feature iterations, examples, and framework-specific harness churn**.
     Include an item ONLY when a specific optimization or bugfix exposes a
     concrete, transferable mechanism or failure mode for `VeRL` / `Megatron` /
     `SGLang` / `vLLM`, and explicitly state the transferable takeaway.
   - For **major/minor releases** on core projects, cover the release's substantive
     core rather than cherry-picking two minor notes: organize `details` across
     core architecture/capability additions, attributed upstream benchmarks
     (preserving exact hardware, model, and workload conditions), concrete breaking
     changes (exact flag/env/API names and replacements), and critical bug fixes.
   - For **focused PR/patch fixes**, state the concrete obstacle or failure mode
     first, then the mechanism/fix, then exact applicability and release/backport
     status (compare tags or check backport PRs before calling it released).
   - Never write release-announcement titles (e.g., "v1.0.0 released") or empty
     filler ("需要做兼容性验证", "收益取决于各自配置", "目标负载上的收益仍待实测",
     or generic "test before upgrading"). Include the optional `action` field only
     when there is a concrete migration step, renamed flag, or targeted verification;
     omit `action` otherwise. Check for reverts and backports.
4. Save `report.json` with the v2 shape below (`details` has 1–6 entries, each
   specifying `label` and either a single `text` or `points` array of 1–6
   nested sub-bullets; use `"points"` whenever a category covers multiple
   independent features, benchmarks, or breaking changes instead of chaining
   them with semicolons in `text`; `action` and Feishu `docUrl` are optional;
   legacy `{ change, impact, action }` reports remain accepted only for historical
   receipt readback). Run
   `node ai-infra-weekly/run.mjs preview REPORT.json`. Read the actual rendered
   `visible` text and recheck the factual claims, version, date, numbers,
   conditions, applicability, and links against the originals. Keep the preview
   with the report. For zero items, keep the local result. If missing coverage
   prevents a conclusion, flag the gaps in Codex.
5. For a nonempty report, publish to the living Feishu Cloud Doc first via
   `node ai-infra-weekly/run.mjs doc-publish REPORT.json` (which creates the doc
   on first run or prepends the new week at the top of the existing doc while
   preserving prior weeks and comments; optionally embed the returned `docUrl`
   in `report.json` and re-run `preview` before IM delivery). Then run
   `node ai-infra-weekly/run.mjs deliver REPORT.json SHA256` with the reviewed
   preview hash. The pinned bot sends to the private recipient in the existing Mac
   configuration. A successful return verifies the message ID, bot, chat, visible
   text and its source links. If an accepted post needs readback again, use the
   same report and hash. A failed or ambiguous send must be reconciled externally.
   Keep the existing attempt record.

```jsonc
{
  "weekEnding": "2026-12-07", // Exclusive Monday boundary in Shanghai.
  "coverage": {
    "Megatron Core": "checked"
    // One entry per weekly source. Use a short Chinese reason for a gap.
  },
  "items": [
    {
      "project": "SGLang",
      "state": "released", // Or "merged" for a PR with unconfirmed release status.
      "version": "v1.0.0", // Exact tag or PR number.
      "date": "2026-12-05",
      "title": "1.0 接口收口与 Rust 路由/前端落地，PD 与长前缀实测提速",
      "details": [
        {
          "label": "架构与能力",
          "points": [
            "sgl-router 0.1.0 正式替换 sgl-model-gateway。",
            "实验性 Rust 前端覆盖绝大部分 HTTP、管理与权重更新接口。"
          ]
        },
        {
          "label": "破坏性变更",
          "points": [
            "移除 0.5 弃用参数（如 --dp-size + --enable-dp-attention 改为 --attn-dp-size）。",
            "管理接口改需 --admin-api-key（仅传 --api-key 返回 403）。"
          ]
        }
      ],
      "action": "替换已移除启动参数并为权重更新、/pause_generation 等管理路由补齐 --admin-api-key。",
      "url": "https://github.com/sgl-project/sglang/releases/tag/v1.0.0"
    }
  ]
}
```

## Local setup and troubleshooting

Run `npm run ai-infra-weekly -- init` once on the deployment Mac to create the
weekly ledger under the ignored `.local/ai-infra-weekly/` directory. Keep this
directory with the checkout and preserve its ledger across upgrades. Scheduled
occurrences do not initialize or replace a ledger. The weekly workflow reads the
existing pinned Mac Feishu settings and uses its own delivery namespace.

Use `npm run ai-infra-weekly -- dry-run REPORT.json SHA256` to verify the native
Feishu CLI request shape without sending. Use the verified Mac host context for
the Lark CLI's existing Keychain and network access. Run `npm test`, `npm run
check` and `npm run test:synthetic` after repository changes.

## Living Feishu Doc & `@Bot` Comment Bridge

To keep a persistent Feishu Cloud Doc of weekly progress where highlighted text
comments mentioning the bot are answered in-place by Antigravity (`agy`):

1. Preview the doc Markdown locally:
   `node ai-infra-weekly/run.mjs doc-preview REPORT.json`
2. Publish (creates the living doc on first run and prepends new weeks at the top
   on subsequent runs, recording state in `.local/ai-infra-weekly/doc-state.json`):
   `node ai-infra-weekly/run.mjs doc-publish REPORT.json [--notify] [--task]`
   Pass `--notify` to send an idempotent Feishu reminder with the doc link via
   the pinned bot, and `--task` to create an idempotent Feishu Task assigned to
   the configured `userId` (requires `task:task:read, task:task:write` scopes on
   the app; task creation failure is non-fatal).
3. Start the comment-to-Antigravity bridge (requires the Feishu app console to
   subscribe to `drive.notice.comment_add_v1` once):
   `node ai-infra-weekly/run.mjs watch-comments [--model gemini-4-neon-high]`
   Only comments from the configured owner `userId` on tracked living docs that
   `@mention` the bot (or follow an active bot-replied thread) are answered in-place
   with `agy --mode plan` and `drive +add-reply`. Initial
   turns use item-scoped doc excerpts (preferring `docs +fetch --scope keyword`),
   follow-up turns send delta-only replies into the existing `--conversation`, and
   `/eli5` / `/show-me` skill meta is embedded on demand. `watch-comments` also
   runs periodic `catchUpComments` sweeps (default every 120 s; override with
   `--catchup-interval <seconds>`, `0` to disable) to recover comments missed
   across WebSocket disconnects.
