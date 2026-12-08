# Cocos Creator 2.x notes for bug fixing

Read this before editing a `.prefab` or `.fire` file. Tool: `python3 "$SKILL_DIR/scripts/cocos_prefab.py" <command>`; it rewrites files in Creator's own JSON layout and refuses files it would reformat.

## Finding things cheaply

- `find FILE text` lists matching nodes with their path; `tree FILE --root ID --depth 1` shows one level. Prefer these to reading a prefab (game prefabs run to tens of thousands of lines).
- A script attached to a node shows up as its compressed class id: `uuid assets/scripts/Foo.js.meta` prints it; grep that id across `assets/**/*.prefab` and `*.fire` to find where the script lives.
- A sprite frame id (`sf=` in `tree`) maps to a file with `asset <first 8 chars>`.
- Locale strings usually live in JSON files (`assets/locales/*.json`); grep the visible text from the screenshot to find both the key and the code that sets it.

## Layout of the JSON

- An array of objects. `[0]` is the asset (`cc.Prefab` / `cc.SceneAsset`), `[1]` the root node of a prefab. References are `{"__id__": index}`.
- Node: `_name`, `_parent`, `_children`, `_components`, `_prefab` (its `cc.PrefabInfo`), `_active`, `_opacity`, `_color`, `_contentSize`, `_anchorPoint`, and `_trs.array` = `[x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ]`.
- `cc.Label`: `_string` and `_N$string`, `_fontSize`, `_lineHeight`, `_N$overflow` (0 none, 1 clamp, 2 shrink, 3 resize height), `_enableWrapText`, `_N$horizontalAlign`. Shrink without wrap makes long text tiny; wrap plus resize-height grows downwards.
- `cc.Button.clickEvents` -> `cc.ClickEvent` with `target` (node), `_componentId` (compressed script class id) and `handler` (method name).
- `cc.Mask`: the node's size is the visible hole (inverted masks dim everything else). Touches pass through a hole to whatever is below; add an input blocker when only one thing may be tapped.
- `sp.Skeleton`: `_N$skeletonData` and `defaultAnimation`. Frames and other art inside a Spine animation are attachments in its skeleton JSON; `setAttachment` can only switch among attachments of the same slot, so new art means the designer exports the Spine again (an `ask`).

## Editing

- `set FILE ID:key=value ...` covers x, y, s (sx/sy), w, h, ax, ay, active, opacity, color=r,g,b, fs, lh, string. `copy SRC ID DST PARENT --handler onX --component <class id>` moves a node subtree (for example a button that exists, hidden, in a similar prefab) and re-targets its click events. Run `check FILE` after every edit.
- Runtime code often wins over the prefab: open animations that `scaleTo(…, 1)`, `cc.Widget` alignment, `cc.Layout` spacing, code that sets positions from `fitHeight` or the safe area. Read the script that opens the screen before trusting a prefab value.
- Making a whole popup bigger: scale its content container, then check it still fits a 750-wide design and does not collide with the top HUD.
- Tell the user if the editor may have the file open: Creator can overwrite an edited prefab with its own copy when that copy is saved.

## When every screen looks wrong

If many bugs say the game is small, offset or leaves gaps on tall or notched phones, look for one global cause first: canvas fit policy, a camera zoom applied for a safe area, or a startup `fitHeight` computation. One root fix there beats resizing each popup, but it touches every screen: mention it in the report and ask for testing on several aspect ratios.

## Building (only when the user asks)

- From a terminal inside VS Code or another Electron app, unset `ELECTRON_RUN_AS_NODE`, or Creator starts as plain Node: `env -u ELECTRON_RUN_AS_NODE /Applications/Cocos/Creator/<version>/CocosCreator.app/Contents/MacOS/CocosCreator --path <project> --build "platform=web-mobile;debug=true;buildPath=<temp dir>"`.
- Build into a temporary folder, never over the team's `build/`, and check `git status` afterwards.
