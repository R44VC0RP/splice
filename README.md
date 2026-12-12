# Splice

Splice is a local video editor for you and your coding agent. You mark a frame in the browser, the agent edits the timeline through the `splice` CLI, and you compare the result without reloading. Preview and export use the same [fframes](https://crates.io/crates/fframes) renderer.

![Splice showing a title shot, the review queue, and a timeline with seven video clips and a stereo music track](docs/images/editor.png)

## Run it on a Mac

The renderer uses Metal. Install the Xcode Command Line Tools (`xcode-select --install`), [Bun](https://bun.sh/), and [Rust](https://rustup.rs/) with the current stable toolchain. With [Homebrew](https://brew.sh/):

```sh
brew install ffmpeg x264 pkgconf cmake nasm

git clone https://github.com/R44VC0RP/splice.git
cd splice
(cd engine && cargo build --release --locked)
(cd server && bun install --frozen-lockfile)
(cd web && bun install --frozen-lockfile && bun run build)

bun run server/src/main.ts
```

Open **[http://127.0.0.1:4740](http://127.0.0.1:4740)**. Leave that terminal running. The server starts the render engine and serves the editor. Next time, just run `bun run server/src/main.ts` from the checkout.

## Make your first cut

1. Click **New project**, then click **Untitled** to rename it.
2. Drop a video into the editor or click **+** in the **Project** panel. Double-click the imported clip to append it, or drag it to a specific time. A video with sound gets linked picture and audio clips.
3. Press **Space** to play or pause. Step one frame at a time with **←** and **→**. Press **C** and click a clip to split it, then **V** to select and move clips.
4. Pause on a detail you want changed. Press **N**, draw on the picture, type a note, and press **Enter**. Splice saves both the marked frame and a clean copy for comparison.

![An arrow on the record label shows where to push in, alongside the note asking for two versions](docs/images/notes.png)

## Give the note to an agent

In a second terminal, start in the cloned `splice` directory. Add the CLI to this shell and find your project's ID:

```sh
export PATH="$PWD/cli/bin:$PATH"
splice projects
```

Replace `PROJECT_ID` with the ID from the first column:

```sh
cd "$HOME/Splice/PROJECT_ID"
splice show
splice brief
```

Start a coding agent such as [OpenCode](https://opencode.ai/) **in that project folder**. Splice puts an `AGENTS.md` there with the CLI instructions. The agent runs in its own terminal; the browser shows its edits as they happen. Try this prompt:

> Read the open note and look at the marked frame. Make two versions of the push-in, one subtle and one tight. Check both takes, then mark the note ready for my review.

<details>
<summary>Try the same edit yourself with the CLI</summary>

For the opening shot above, the label is centered horizontally and the cut to the title is at 1.4 seconds. Replace `NOTE_ID` with the ID from `splice brief`, and adjust the timing and focal point for your footage.

```sh
note=NOTE_ID
splice motion add camera --note "$note" --take Subtle --at 0 --dur 1.4s --scale 1.18 --x 0.5 --y 0.36
splice motion add camera --note "$note" --take Tight  --at 0 --dur 1.4s --scale 1.55 --x 0.5 --y 0.36
splice strip --note "$note" -o proof.jpg
splice check
```

Open `proof.jpg` to inspect frames around the edit. When you're happy with it, send it to the review queue:

```sh
splice note ready "$note" "Added two push-ins on the label. Both ease back out before the title."
```

For more commands, run `splice --help` and `splice motion --help`. Use the CLI for edits so the server can track revisions and undo changes.

</details>

## Review the result

In **Takes**, click a thumbnail to switch versions. **Replay** plays the move; **Bypass** shows the cut without it. In **Notes → Review**, click **Compare** and drag the divider between the original frame and the current one.

<p>
  <img src="docs/images/takes.png" width="54%" alt="Subtle and Tight camera takes, with Subtle selected">
  <img src="docs/images/compare.png" width="44%" alt="Before and Now divider showing the original label on the left and the tighter framing on the right">
</p>

Choose **Accept** to close the note or **Request changes** to leave feedback for the next pass.

## Export an MP4

**Export → Save as…** lets you choose a filename and destination. Browsers without a file picker show **Download MP4** instead. Use **Save last export as…** or **Download last export** to get another copy without rendering again.

**Export → Export to project folder** writes to `~/Splice/PROJECT_ID/exports/`. From the project folder, `splice export --wait` does the same and prints the finished path.

See [server settings](server/README.md) to change the project directory, port, or preview cache size.
