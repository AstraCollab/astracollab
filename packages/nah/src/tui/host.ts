/**
 * Interactive alternate-screen host.
 *
 * Replaces the line-oriented readline loop when a TTY is available. The whole
 * point versus the plain renderer is layout: a `ScrollView` owns the transcript
 * and the `Editor` is a sibling pinned below it, so streamed output can never
 * land on the line the user is typing. Submitting while a turn runs steers it
 * instead of queueing a new one.
 */
import * as nodePath from "node:path";
import {
  Editor,
  HStack,
  Key,
  ScrollView,
  Text,
  TuiAltScreen,
  VStack,
  matchesKey,
  type Terminal,
} from "@earendil-works/pi-tui";
import { getModelOptions } from "../model-catalog.js";
import { pickModel } from "../model-picker.js";
import { listSessions, pickSession, type SessionRow } from "../session-picker.js";
import { resolveModel } from "../model.js";
import { saveLastModel } from "../model-preferences.js";
import { flushStopNotice, providerTokenTotals, runTurn, resolveInjection, type SessionState } from "../session.js";
import { childEventLine } from "../child-events.js";
import { applyUsageEvent, handleSlashCommand, setActiveModel, setupProvider } from "../repl.js";
import { handleCogmemCommand } from "../cogmem-command.js";
import { confirmOnStdout, runStudioCommand } from "../studio-command.js";
import { attachStudio } from "../telemetry-export.js";
import { defaultSessionFile, withFileInclusions } from "../context.js";
import { c } from "../render.js";
import { exclusiveCommands, renderCommandHelp, SLASH_COMMANDS } from "../commands.js";

import { TurnOutput, userText } from "./output.js";
import { ContextSidebar, type SidebarData } from "./sidebar.js";
import { createClipboardWriter } from "./clipboard.js";
import { createSlashCommandProvider } from "./slash-autocomplete.js";
import { editorTheme } from "./theme.js";

/**
 * Commands that take the terminal over with their own full-screen UI. They must
 * not run mid-turn, and the TUI has to step aside while they do.
 */
const REBUILT = exclusiveCommands();

/**
 * Whether this input needs the terminal to itself.
 *
 * `/session` is only exclusive when bare: the form that opens a picker needs
 * the screen, but `/session <id>`, `new` and `off` are ordinary transcript
 * commands. Without this, typing `/session <id>` mid-turn would be refused
 * instead of queued like every other non-exclusive command.
 */
const needsTerminalAlone = (input: string): boolean => {
  const name = input.split(" ")[0]!.replace(/^\//, "");
  if (!REBUILT.has(name)) return false;
  if (name === "session") return !input.slice(name.length + 1).trim();
  return true;
};

export type TuiHostOptions = {
  state: SessionState;
  /** Injectable for tests; defaults to the real process terminal. */
  terminal: Terminal;
  /** Called when the user asks to quit, so the caller can exit the process. */
  onQuit?: () => void;
};

/**
 * Everything the TUI switches on, undone in one shot.
 *
 * Mouse reporting is the important one. pi-tui enables 1000/1002/1003/1004/1006
 * and only disables them from `beforeTerminalStop`, which a crash, a kill or a
 * thrown error skips. A terminal left in SGR-mouse mode sends
 * `ESC[<35;col;rowM` on every pointer move, and whatever reads stdin next —
 * usually the shell — prints those parameters as literal text until the tab is
 * closed. Only `reset` clears it.
 */
export const TERMINAL_RESTORE_SEQUENCE =
  "\u001b[?1006l\u001b[?1004l\u001b[?1003l\u001b[?1002l\u001b[?1000l" + // mouse reporting off
  "\u001b[?2004l" + // bracketed paste off
  "\u001b[<u" + // Kitty keyboard protocol off
  "\u001b[?25h" + // cursor on
  "\u001b[?1049l"; // leave the alternate screen

export const startTuiHost = async (options: TuiHostOptions): Promise<void> => {
  const { state, terminal } = options;
  // A verified clipboard writer. Without this the TUI writes an OSC 52 escape
  // and reports "Copied!" whether or not the terminal honoured it.
  const copySelection = createClipboardWriter();
  const screen = new TuiAltScreen(terminal, undefined, undefined, {
    // SGR mouse reports (1003/1006) are what a terminal echoes as
    // "35;107;19M" if they ever leak into a text buffer. Opt out with
    // NAH_NO_MOUSE=1 if your terminal mishandles them; drag-select and wheel
    // scrolling are what you lose, and Cmd+C copy still works.
    mouse: process.env.NAH_NO_MOUSE !== "1",
    copyOnSelect: true,
    copySelection,
  });

  const output = new TurnOutput(() => state.activeFileChanges ?? []);
  // A resumed session is already in `state.messages`; show it, otherwise the
  // pane looks empty and the history reads as lost.
  output.seedHistory(state.messages);
  // Switching sessions mid-run replaces the transcript, not just the state.
  state.onSessionSwitch = (messages) => {
    output.reset();
    output.seedHistory(messages);
    status.setText("");
    refreshPrompt();
    screen.requestRender(true);
  };
  const status = new Text("", 1, 0);
  const editor = new Editor(screen, editorTheme, { paddingX: 1, autocompleteMaxVisible: 8 });

  /**
   * Seed recall from the resumed transcript.
   *
   * Oldest first, because the editor prepends: the most recent prompt has to
   * end up first for Up to find it. Bounded so resuming a very long session
   * cannot spend the whole scrollback on the prompt box.
   */
  const RESUMED_HISTORY = 50;
  for (const message of state.messages.slice(-RESUMED_HISTORY * 2)) {
    if (message.role !== "user") continue;
    const text = userText(message.content);
    if (text) editor.addToHistory(text);
  }

  const scroll = new ScrollView(output, { follow: "end", primary: true });

  /**
   * Session state, read fresh on every repaint.
   *
   * A snapshot would need invalidating from every mutation site; a getter costs
   * one object literal per frame and cannot go stale.
   */
  const sidebarData = (): SidebarData => {
    const base = state.sessionBasePath ?? defaultSessionFile(state.cwd);
    // On the provider's count: the prompt includes the cached prefix, so the
    // panel agrees with the provider's own dashboard rather than with the
    // uncached remainder the harness bills at the full rate.
    const tokens = providerTokenTotals(state);
    return {
      // The session file's stem is its id: `/resume` and the files on disk both
      // key off it, so printing it is what makes a bug report actionable.
      sessionId: nodePath.basename(base, ".jsonl"),
      sessionName: state.name,
      cwd: state.sandboxCwd ?? state.cwd,
      workspaceRoot: state.workspaceRoot ?? null,
      modelProvider: state.model?.provider ?? "none",
      modelId: state.model?.modelId ?? "not configured",
      contextUsedTokens: state.contextUsedTokens,
      contextEstimated: state.contextUsageEstimated,
      inputTokens: tokens.promptTokens,
      outputTokens: tokens.outputTokens,
      totalTokens: tokens.totalTokens,
      cacheReadTokens: state.cacheReadTokens,
      cacheWriteTokens: state.cacheWriteTokens,
      cacheHitRate: state.cacheHitRate,
      spendUsd: state.spendUsd,
      // Only ever a ceiling the user asked for. `null` renders as a bare spend
      // figure rather than implying a limit that does not exist.
      spendLimitUsd: state.turnSpendLimitUsd,
      turns: state.turns,
      permissions: state.permissions,
      providerStatus: state.providerStatus,
      undoDepth: state.undoHistory.length,
      planSteps: state.taskLedger?.steps?.length ?? null,
      studioConnected: state.studio !== null,
      reasoningTrace: state.reasoningTrace,
    };
  };
  const sidebar = new ContextSidebar(sidebarData, () => terminal.rows);

  // Below 96 columns the transcript cannot hold a line of prose beside a panel,
  // so the sidebar is dropped rather than squeezing the editor to nothing.
  const SIDEBAR_WIDTH = 30;
  const withSidebar = (width: number): boolean => width >= 96;
  let sidebarShown = withSidebar(terminal.columns);

  const layoutRoot = () => {
    // The transcript takes every row the editor does not need, and gives them
    // all back when the terminal is short. Without `grow` on the scroll the
    // editor sat directly under the transcript rather than at the bottom of
    // the frame, and `shrink` let the two border rows be squeezed away
    // entirely, so a full session lost the separation above the textbox.
    // `shrink: 0` plus a `minSize` of the editor's natural three rows
    // (border, text, border) makes those dividers unconditional.
    const main = new VStack([
      { component: scroll, grow: 1, shrink: 1, minSize: 0 },
      { component: status, shrink: 0 },
      { component: editor, shrink: 0, minSize: 3 },
    ]);
    if (sidebarShown) {
      return new HStack([
        { component: main, grow: 1, minSize: 48 },
        { component: sidebar, basis: SIDEBAR_WIDTH },
      ]);
    }
    return main;
  };
  let root = layoutRoot();
  screen.setLayoutRoot(root);

  /**
   * Add or drop the panel as the terminal changes size.
   *
   * pi-tui owns the repaint on SIGWINCH but exposes no resize callback, so the
   * host listens on the stream itself. Only a change of visibility rebuilds the
   * root; a resize that leaves the decision alone is left to the layout engine,
   * which re-allocates columns on its own.
   */
  const syncSidebar = () => {
    const next = withSidebar(terminal.columns);
    if (next === sidebarShown) return;
    sidebarShown = next;
    root = layoutRoot();
    screen.setLayoutRoot(root);
  };
  process.stdout.on("resize", syncSidebar);
  screen.setFocus(editor);

  /**
   * Hand the terminal to another full-screen UI and take it back afterwards.
   *
   * The model picker drives stdin itself in raw mode and writes its own
   * alt-screen frames, so the TUI has to release both. `preserveScreen` keeps
   * what we already painted so the picker can overwrite it cleanly.
   */
  const exclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
    screen.stop({ preserveScreen: true });
    try {
      return await fn();
    } finally {
      screen.start();
      screen.setLayoutRoot(root);
      screen.setFocus(editor);
      screen.requestRender(true);
    }
  };

  // `/` opens the modal; the editor auto-triggers on it at the start of a line.
  editor.setAutocompleteProvider(
    createSlashCommandProvider(
      SLASH_COMMANDS.map((command) => ({
        name: command.name,
        description: command.description,
        argumentHint: command.argumentHint,
      })),
    ),
  );

  // Held in an object rather than plain `let` bindings: both are assigned from
  // inside nested callbacks, where TypeScript's narrowing would otherwise pin
  // them to `null` and report every later read as unreachable.
  const run: {
    abort: AbortController | null;
    turn: { steer(text: string): boolean } | null;
    /** True once Ctrl-C has already asked the current turn to stop. */
    abortRequested: boolean;
  } = { abort: null, turn: null, abortRequested: false };
  const deferredCommands: string[] = [];
  let finished: (() => void) | null = null;
/** First Ctrl+C pressed, waiting for a second to quit nah entirely. */
let quitPending = false;
let quitTimeout: ReturnType<typeof setTimeout> | null = null;
/** First Escape pressed, waiting for a second to confirm stopping a run. */
let stopPending = false;
let stopTimeout: ReturnType<typeof setTimeout> | null = null;

const clearQuitPending = () => {
  quitPending = false;
  if (quitTimeout) { clearTimeout(quitTimeout); quitTimeout = null; }
};
const clearStopPending = () => {
  stopPending = false;
  if (stopTimeout) { clearTimeout(stopTimeout); stopTimeout = null; }
};
  /** A pending tool-approval question, answered by the next editor submission. */
  let approval: { question: string; resolve: (answer: string) => void } | null = null;

  /**
   * Answer an approval prompt from inside the TUI.
   *
   * The readline fallback cannot work here: stdin belongs to the TUI in raw
   * mode, so its question would be painted over and never answered, leaving the
   * tool promise pending and the run wedged on the first mutating call.
   */
  state.setApprovalPrompt?.((question) =>
    new Promise<string>((resolve) => {
      // Plain text on an amber panel. The fill arrives through `addApproval`'s
      // background function rather than as escapes in this string, because the
      // layout clamps rows to the terminal width and would cut a trailing escape
      // off mid-sequence.
      output.addApproval(`  ! ${question}`);
      approval = { question, resolve };
      refreshPrompt();
      screen.requestRender(true);
    }),
  );

  /**
   * Slash commands normally write straight to stdout. In the alternate screen
   * that would punch a hole through the layout, so route their output into the
   * transcript instead.
   */
  const sink = {
    write(chunk: string) {
      for (const line of chunk.replace(/\n$/, "").split("\n")) {
        output.addLine(output.hasOpenStream ? `  ${line}` : line);
      }
      screen.requestRender();
      return true;
    },
  } as unknown as NodeJS.WriteStream;

  /**
   * Render each delegated child as it works.
   *
   * The alternative was silence: the transcript showed one pending
   * `delegate_task` and then nothing until the finished diff came back, so a
   * fan-out that spent minutes in children looked exactly like a hang. Lines are
   * indented under the child they belong to, which is what makes three
   * concurrent runs readable rather than interleaved noise.
   */
  state.setChildEventHandler?.((event) => {
    if (event.type === "subtask-start") {
      output.addLine(c.dim(`  ⧗ ${event.title}`));
      screen.requestRender();
      return;
    }
    if (event.type === "subtask-finish") {
      const { result } = event;
      const calls = `${result.toolCalls} tool call${result.toolCalls === 1 ? "" : "s"}`;
      output.addLine(
        result.status === "error"
          ? c.red(`  ✗ ${event.title} — ${result.error ?? "failed"}`)
          : c.dim(`  ✓ ${event.title} — ${calls}, ${result.steps} steps`),
      );
      screen.requestRender();
      return;
    }
    const line = childEventLine(event.title, event.event);
    if (!line) return;
    output.addLine(line);
    screen.requestRender();
  });

  const setStatus = (text: string) => {
    status.setText(text);
    screen.requestRender();
  };

  const refreshPrompt = () => {
    if (approval) {
      setStatus(`${c.yellow("! approval required")}  ${c.dim("y allow  ·  n deny  ·  a always tool  ·  A always this call")}`);
      return;
    }
    const location = sidebarShown ? "" : `  ${c.dim("in")} ${c.dim(state.cwd)}`;
    setStatus(
      run.turn
        ? `${c.purple("● working")}  ${c.dim("type to steer  ·  / for commands")}`
        : `${c.purple("◆")} ${c.dim(state.model?.spec ?? "no model selected")}  ${c.dim("·")} ${c.dim(state.permissions)}${location}`,
    );
  };

  const startTurn = (input: string) => {
    const files = input.match(/@([^\s]+)/g)?.map((s) => s.slice(1)) ?? [];
    const bare = input.replace(/@[^\s]+/g, "").trim();
    void withFileInclusions(state.cwd, files, bare).then(async (prompt) => {
      run.abort = new AbortController();
      output.addLine(`${c.magenta("❯")} ${c.bold(prompt)}`, "user");
      // Awaited here rather than inside `runTurn`, which is synchronous: the
      // hosted backend has to answer before the request exists. The pause is
      // invisible because the status line is already showing the turn starting.
      const injection = await resolveInjection(state, prompt);
      const turn = await runTurn(state, prompt, { signal: run.abort.signal }, injection);
      run.turn = { steer: (text) => turn.steer(text) };
      refreshPrompt();

      void (async () => {
        try {
          for await (const event of turn.events) {
            // The sidebar reads context size, cache hit rate, and output tokens
            // off the state, and nothing else writes them. Consuming the stream
            // without this left every one of those at zero for the whole session.
            applyUsageEvent(state, event);
            output.apply(event);
            screen.requestRender();
          }
          await turn.done;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const firstLine = msg.split(/\r\n|\r|\n/)[0] ?? msg;
          output.addLine(c.red(`  ${firstLine.slice(0, 200)}`));
          screen.requestRender();
        } finally {
          run.abort = null;
          run.turn = null;
          run.abortRequested = false;
          // Before `refreshPrompt`, so a stop that is not a finish is the last
          // thing on screen rather than scrolling away under a normal status
          // line. Cleared after rendering, so it is shown once per occurrence.
          if (state.stopNotice) {
            flushStopNotice(state, (line) => output.addLine(c.yellow(`  ${line}`)));
            screen.requestRender();
          }
          await drainDeferred();
          refreshPrompt();
          screen.requestRender();
        }
      })();
    });
  };

  /** `/model` and `/provider` own the terminal; run them with the TUI stepped aside. */
  const runExclusiveCommand = async (input: string): Promise<void> => {
    const name = input.split(" ")[0]!.slice(1);
    const arg = input.slice(name.length + 2).trim();

    if (name === "model") {
      // `/model <provider:model-id>` is a direct switch and needs no picker.
      if (arg) {
        try {
          const model = await resolveModel(arg);
          setActiveModel(state, model);
          await saveLastModel(model.spec);
          output.addLine(c.green(`  model → ${model.spec}`));
        } catch (error) {
          output.addLine(c.red(`  ${arg}: ${error instanceof Error ? error.message : String(error)}`));
        }
        return;
      }
      output.addLine(c.dim("  Loading model catalog…"));
      screen.requestRender(true);
      const selected = await exclusive(async () => pickModel(await getModelOptions()));
      if (!selected) {
        output.addLine(c.dim("  model selection cancelled"));
        return;
      }
      try {
        const model = await resolveModel(selected);
        setActiveModel(state, model);
        await saveLastModel(model.spec);
        output.addLine(c.green(`  model → ${model.spec}`));
      } catch (error) {
        output.addLine(c.red(`  ${selected}: ${error instanceof Error ? error.message : String(error)}`));
      }
      return;
    }

    if (name === "session") {
      // `/session <id|new|off>` are direct actions that need no picker, so they
      // go straight to the shared handler and stay in the transcript.
      if (arg) {
        output.addLine(c.dim(`  /session ${arg}…`));
        screen.requestRender(true);
        await handleSlashCommand(input, state, state.cwd, sink);
        return;
      }
      output.addLine(c.dim("  Loading sessions…"));
      screen.requestRender(true);
      let sessions: SessionRow[] = [];
      try {
        sessions = await listSessions(state.cwd, state.store?.path);
      } catch (error) {
        output.addLine(
          c.red(`  could not list sessions: ${error instanceof Error ? error.message : String(error)}`),
        );
        return;
      }
      if (!sessions.length) {
        output.addLine(c.dim("  (no saved sessions for this directory)"));
        return;
      }
      const selected = await exclusive(() => pickSession(sessions, state.store?.path));
      if (!selected) {
        output.addLine(c.dim("  session selection cancelled"));
        return;
      }
      // Hand the chosen id back through the normal `/session <id>` path so both
      // entry points resolve, load and restore a session identically.
      await handleSlashCommand(`/session ${selected}`, state, state.cwd, sink);
      return;
    }

    if (name === "provider") {
      output.addLine(c.dim("  Provider setup…"));
      screen.requestRender(true);
      await exclusive(async () => {
        await setupProvider(state, arg, { write: (chunk: string) => sink.write(chunk) } as never);
      });
      return;
    }

    if (name === "studio") {
      // Exclusive for the same reason `/provider` is: the first run installs a
      // package, and that question needs the terminal. The Studio it starts does
      // not — that runs in the background, so this is back in the transcript
      // before the next prompt is drawn.
      output.addLine(c.dim("  Studio…"));
      screen.requestRender(true);
      await exclusive(async () => {
        await runStudioCommand(input, {
          cwd: state.cwd,
          out: { write: (chunk: string) => sink.write(chunk) } as never,
          confirm: confirmOnStdout,
        });
      });
      const attached = await attachStudio(state);
      if (attached) {
        output.addLine(c.dim(`  this session is reporting to ${attached.endpoint.url} as ${attached.agent.name}`));
      }
      screen.requestRender(true);
      return;
    }

    if (name === "mcp") {
      // `/mcp connect` prompts for a bearer token, so it needs the terminal.
      // `list` and `tools` do not, but running the whole command exclusively is
      // simpler and keeps a mid-turn `/mcp` from racing the stream.
      output.addLine(c.dim("  MCP…"));
      screen.requestRender(true);
      await exclusive(async () => {
        await handleSlashCommand(input, state, state.cwd, sink);
      });
      screen.requestRender(true);
      return;
    }

    if (name === "cogmem") {
      // Its own terminal, because setup asks questions and the key prompt takes
      // over the screen the same way the provider one does.
      output.addLine(c.dim("  Cognitive Memory…"));
      screen.requestRender(true);
      await exclusive(async () => {
        await handleCogmemCommand(
          { state, out: { write: (chunk: string) => sink.write(chunk) } as never },
          arg,
        );
      });
      // The backend may have changed under the turn loop, and `/memory` is the
      // only place that shows which one is live, so leave the reader something
      // to check.
      output.addLine(c.dim("  Run /cogmem to see the connection, /memory to see what was injected."));
    }
  };

  const dispatch = async (input: string): Promise<void> => {
    const name = input.split(" ")[0]!.replace(/^\//, "");
    if (needsTerminalAlone(input)) {
      await runExclusiveCommand(input);
      return;
    }
    if (input === "/help") {
      for (const line of renderCommandHelp().split("\n")) output.addLine(line);
      return;
    }
    const result = await handleSlashCommand(input, state, state.cwd, sink);
    if (result === "quit") {
      finished?.();
      return;
    }
    if (typeof result === "object") {
      // The TUI sends turns from the editor, so a command that built a prompt for
      // the agent (`/workflow new ...`) submits it as the next message instead of
      // printing it and leaving the user to paste it back.
      editor.onSubmit?.(result.prompt);
    }
  };

  const drainDeferred = async () => {
    while (deferredCommands.length > 0) {
      await dispatch(deferredCommands.shift()!);
    }
  };

  editor.onSubmit = (raw: string) => {
    const input = raw.trim();
    editor.setText("");
    if (!input) return;

    // A pending approval takes priority: the agent is blocked on this answer.
    if (approval) {
      const answer = input.toLowerCase();
      const pending = approval;
      approval = null;
      output.addLine(
        answer === "a" ? c.dim("  always allowing for this session") : `  ${c.dim("answer:")} ${input}`,
      );
      pending.resolve(answer);
      refreshPrompt();
      screen.requestRender();
      return;
    }

    /**
     * Shell-style recall. pi-tui's editor already walks history on Up/Down and
     * gates it to the first visual line, so this only has to feed it.
     *
     * Recorded after the approval branch so a `y` answering a tool prompt never
     * lands in history, and only for real messages: recalling a `/command` and
     * pressing Enter would re-run it. A steered message counts - it was sent.
     */
    if (!input.startsWith("/")) editor.addToHistory(input);

    if (run.turn) {
      if (input.startsWith("/")) {
        const name = input.split(" ")[0]!.replace(/^\//, "");
        if (needsTerminalAlone(input)) {
          output.addLine(c.dim(`  /${name} needs the terminal to itself — wait for the turn to finish`));
          screen.requestRender();
          return;
        }
        deferredCommands.push(input);
        output.addLine(`  ${c.cyan("↳")} ${c.dim(`${input} queued for when the turn settles`)}`);
        screen.requestRender();
        return;
      }
      if (run.turn.steer(input)) {
        output.addLine(`  ${c.magenta("↳")} ${c.dim("steering:")} ${input}`);
        screen.requestRender();
        return;
      }
      // The run settled between the keystroke and this call; fall through and
      // treat the line as a fresh prompt rather than dropping it.
      run.turn = null;
    }

    if (input === "/quit" || input === "/exit") {
      finished?.();
      return;
    }
    if (input.startsWith("/")) {
      void (async () => {
        try {
          await dispatch(input);
        } catch (error) {
          output.addLine(c.red(`  ${error instanceof Error ? error.message : String(error)}`));
        }
        refreshPrompt();
        screen.requestRender();
      })();
      return;
    }
    startTurn(input);
  };

  // Ctrl-C aborts the turn (or exits when idle); Ctrl-D exits when the editor
  // is empty. Both are handled here because raw mode disables the tty's own
  // ISIG handling, so without this there is no keyboard way out of the TUI.
  //
  // Cmd+C copies the selection when there is one, matching platform convention.
  // Without it there is no keyboard route to the clipboard, since copy-on-select
  // requires a mouse — and plain Ctrl+C must keep aborting.
  screen.addInputListener((data) => {
    const hasText = editor.getText().trim().length > 0;

    if (data === "\x03") {
      // Copy, when the terminal can tell Cmd/Ctrl apart (Kitty keyboard
      // protocol, which pi-tui negotiates). Falls through to clear/quit otherwise.
      if (
        screen.hasActiveSelection() &&
        (matchesKey(data, Key.super("c")) || matchesKey(data, Key.ctrlShift("c")))
      ) {
        void screen.copyActiveSelectionToClipboard();
        return { consume: true };
      }
      // With text in the editor, Ctrl+C clears it.
      if (hasText) {
        editor.setText("");
        screen.requestRender();
        return { consume: true };
      }
      // No text: first Ctrl+C warns, second quits nah entirely.
      if (quitPending) {
        clearQuitPending();
        finished?.();
      } else {
        clearStopPending();
        quitPending = true;
        quitTimeout = setTimeout(clearQuitPending, 3000);
        output.addLine(c.dim("  (press Ctrl+C again to quit nah)"));
      }
      screen.requestRender();
      return { consume: true };
    }

    if (data === "\x1b") {
      // With text in the editor, Escape clears it.
      if (hasText) {
        editor.setText("");
        screen.requestRender();
        return { consume: true };
      }
      // Escape stops a running turn: first press warns, second confirms.
      if (run.abort && !run.abortRequested) {
        if (stopPending) {
          clearStopPending();
          run.abortRequested = true;
          run.abort.abort();
          output.addLine(c.dim("  (turn stopped)"));
        } else {
          clearQuitPending();
          stopPending = true;
          stopTimeout = setTimeout(clearStopPending, 3000);
          output.addLine(c.dim("  (press Esc again to confirm stop)"));
        }
        screen.requestRender();
        return { consume: true };
      }
      // Escape with no text and no turn: consume, do nothing.
      return { consume: true };
    }

    if (data === "\x04" && !hasText) {
      finished?.();
      return { consume: true };
    }
    return undefined;
  });

  /**
   * Undo everything the TUI switched on, synchronously and idempotently.
   *
   * Registered on `exit` because a stuck turn, an uncaught throw, or a SIGTERM
   * can all bypass the normal teardown. Skipping it leaves the shell in raw mode
   * inside the alternate screen with bracketed paste, the Kitty keyboard
   * protocol and mouse reporting still active — the terminal looks frozen on the
   * last painted frame and the shell echoes garbage until it is reset.
   */
  const restoreTerminal = (): void => {
    try {
      if (process.stdout.isTTY) {
        process.stdout.write(TERMINAL_RESTORE_SEQUENCE);
      }
      if (process.stdin.isTTY && process.stdin.setRawMode) {
        process.stdin.setRawMode(false);
      }
    } catch {
      // Nothing useful to do while tearing down.
    }
  };
  const onSignal = (): void => {
    restoreTerminal();
    process.exit(0);
  };
  process.once("exit", restoreTerminal);
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);

  try {
    await new Promise<void>((resolve) => {
      finished = resolve;
      screen.start();
      // Said once, here, rather than left for `/memory` to reveal: a fallback to
      // local memory looks exactly like working memory until a fact someone
      // taught yesterday fails to arrive.
      if (state.memoryNote) output.addLine(c.dim(`  memory: ${state.memoryNote}`));
      refreshPrompt();
      screen.requestRender(true);
    });
  } finally {
    process.stdout.off("resize", syncSidebar);
    if (run.abort) run.abort.abort();
    try {
      screen.stop();
    } finally {
      restoreTerminal();
      process.off("exit", restoreTerminal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
      options.onQuit?.();
    }
  }
};
