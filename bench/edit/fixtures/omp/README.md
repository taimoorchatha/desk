# omp-edit: 40 fixtures from oh-my-pi

Copied unchanged from oh-my-pi's `typescript-edit-benchmark` (commit b9a42ec, MIT; see `LICENSE`, which also carries pi-mono's notice). Each task is a folder with `input/`, `expected/`, `prompt.md` and `metadata.json`, packed as omp packs them, so the bench's line counts and reviews skip about 17,500 lines of TypeScript data.

omp ships 106 tasks. These 40 take 8 from each of the five groups editing.md names, in name order: duplicate-line, composite multi-edit, identifier multi-edit, single mutations (one per kind), and structural (one per kind, then the next of the first two kinds; duplicate-line has only 6, so structural takes its 2).

List them with `tar -tzf fixtures.tar.gz | grep prompt.md`:

- duplicate-duplicate-line-flip-001
- duplicate-duplicate-line-flip-002
- duplicate-duplicate-line-flip-003
- duplicate-duplicate-line-flip-004
- duplicate-duplicate-line-flip-005
- duplicate-duplicate-line-flip-006
- multi-composite-multi-edit-001
- multi-composite-multi-edit-002
- multi-composite-multi-edit-003
- multi-composite-multi-edit-004
- multi-composite-multi-edit-005
- multi-composite-multi-edit-006
- multi-composite-multi-edit-007
- multi-composite-multi-edit-008
- identifier-identifier-multi-edit-001
- identifier-identifier-multi-edit-002
- identifier-identifier-multi-edit-003
- identifier-identifier-multi-edit-004
- identifier-identifier-multi-edit-005
- identifier-identifier-multi-edit-006
- identifier-identifier-multi-edit-007
- identifier-identifier-multi-edit-008
- access-remove-optional-chain-001
- call-swap-call-args-001
- literal-flip-boolean-001
- literal-off-by-one-001
- operator-remove-negation-001
- operator-swap-arithmetic-001
- operator-swap-comparison-001
- operator-swap-equality-001
- structural-duplicate-block-001
- structural-move-distant-block-001
- structural-remove-case-label-001
- structural-swap-adjacent-lines-001
- structural-swap-if-else-001
- structural-swap-sibling-blocks-001
- structural-wrap-redundant-if-001
- structural-duplicate-block-002
- structural-move-distant-block-002
- structural-remove-case-label-002
