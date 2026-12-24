/**
 * Selector de proveedor con busqueda. El `searchSelect` de omp no entrega el
 * pegado al campo de busqueda (ni el pegado entre corchetes ni Ctrl+V), asi
 * que en la TUI este dialogo lo abre `ctx.ui.custom` y acepta ambos.
 */
import type { ExtensionContext, KeybindingsManager } from "@oh-my-pi/pi-coding-agent";
import { type KeyEvent, type PasteEvent, signal } from "@oh-my-pi/pi-tui";
import { jsx, jsxs } from "@oh-my-pi/pi-tui/jsx-runtime";
import type { ProviderChoice } from "./index";

export function choiceMatches(choice: ProviderChoice, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return (
		choice.label.toLowerCase().includes(q) ||
		choice.description.toLowerCase().includes(q) ||
		choice.id.toLowerCase().includes(q)
	);
}

export interface LineState {
	readonly text: string;
	readonly cursor: number;
}

/** Una sola linea: saltos y controles fuera, espacios colapsados. */
export function normalizePaste(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

export function insertText(line: LineState, insert: string): LineState {
	if (!insert) return line;
	return {
		text: line.text.slice(0, line.cursor) + insert + line.text.slice(line.cursor),
		cursor: line.cursor + insert.length,
	};
}

function previousOffset(text: string, at: number): number {
	if (at <= 0) return 0;
	const before = [...text.slice(0, at)];
	return at - (before.at(-1)?.length ?? 1);
}

function nextOffset(text: string, at: number): number {
	if (at >= text.length) return text.length;
	const next = [...text.slice(at)][0];
	return at + (next?.length ?? 1);
}

/** Tecla de edicion del campo de busqueda; `undefined` si no edita. */
export function editSearch(line: LineState, key: KeyEvent): LineState | undefined {
	const { text, cursor } = line;
	switch (key.id) {
		case "left":
			return { text, cursor: previousOffset(text, cursor) };
		case "right":
			return { text, cursor: nextOffset(text, cursor) };
		case "home":
		case "ctrl+a":
			return { text, cursor: 0 };
		case "end":
		case "ctrl+e":
			return { text, cursor: text.length };
		case "backspace": {
			if (cursor === 0) return line;
			const from = previousOffset(text, cursor);
			return { text: text.slice(0, from) + text.slice(cursor), cursor: from };
		}
		case "delete": {
			if (cursor >= text.length) return line;
			return { text: text.slice(0, cursor) + text.slice(nextOffset(text, cursor)), cursor };
		}
		case "ctrl+u":
			return { text: text.slice(cursor), cursor: 0 };
		default:
			break;
	}
	const typed = key.text;
	if (!typed || /[\u0000-\u001f\u007f]/.test(typed)) return undefined;
	if (key.id.startsWith("ctrl+") || key.id.startsWith("alt+") || key.id.startsWith("super+")) return undefined;
	return insertText(line, typed);
}

function isPasteKey(key: KeyEvent, keybindings: KeybindingsManager): boolean {
	if (keybindings.matches(key, "app.clipboard.pasteImage") || keybindings.matches(key, "app.clipboard.pasteTextRaw")) {
		return true;
	}
	return key.id === "ctrl+v" || key.id === "alt+v" || key.id === "shift+insert" || key.id === "ctrl+shift+v";
}

async function spawnText(cmd: string[]): Promise<string> {
	const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
	const timer = setTimeout(() => proc.kill(), 2000);
	try {
		const text = await new Response(proc.stdout).text();
		const code = await proc.exited;
		return code === 0 ? text : "";
	} finally {
		clearTimeout(timer);
	}
}

/** Texto del portapapeles del sistema. Vacio si no se puede leer. */
export async function readClipboardText(): Promise<string> {
	try {
		if (process.platform === "darwin") return await spawnText(["pbpaste"]);
		if (process.platform === "win32") {
			return await spawnText([
				"powershell.exe",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"Get-Clipboard -Raw",
			]);
		}
		if (process.env.WAYLAND_DISPLAY) {
			const wayland = await spawnText(["wl-paste", "--type", "text", "--no-newline"]);
			if (wayland) return wayland;
		}
		if (process.env.DISPLAY) return await spawnText(["xclip", "-selection", "clipboard", "-o"]);
		return "";
	} catch {
		return "";
	}
}

/**
 * Abre el selector y resuelve el id elegido (`auto` o el tag), o `undefined` si se cancela.
 * Solo para `mode === "tui"`: ahi `custom` tiene teclado y pegado.
 */
export function openProviderPicker(
	ctx: ExtensionContext,
	title: string,
	choices: readonly ProviderChoice[],
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((_ui, _theme, keybindings, done) => {
		const search = signal<LineState>({ text: "", cursor: 0 });
		const highlight = signal(0);
		let closed = false;

		const rows = () => choices.filter(choice => choiceMatches(choice, search().text));

		const setSearch = (next: LineState) => {
			const changed = next.text !== search().text;
			search.set(next);
			if (changed) highlight.set(0);
		};

		const move = (delta: number) => {
			const list = rows();
			if (list.length === 0) return;
			const next = (highlight() + delta + list.length) % list.length;
			highlight.set(next);
		};

		const pick = (id: string | null = rows()[highlight()]?.id ?? null) => {
			if (!id || closed) return;
			closed = true;
			done(id);
		};

		const cancel = () => {
			if (closed) return;
			closed = true;
			done(undefined);
		};

		const paste = (raw: string) => {
			const text = normalizePaste(raw);
			if (!text || closed) return;
			setSearch(insertText(search(), text));
		};

		const onPaste = (event: PasteEvent): boolean => {
			paste(event.text);
			return true;
		};

		const onKey = (key: KeyEvent): boolean => {
			if (key.kind === "release") return false;
			if (keybindings.matches(key, "tui.select.cancel") || key.id === "escape" || key.id === "ctrl+c") {
				cancel();
				return true;
			}
			if (keybindings.matches(key, "tui.select.up") || key.id === "up") {
				move(-1);
				return true;
			}
			if (keybindings.matches(key, "tui.select.down") || key.id === "down") {
				move(1);
				return true;
			}
			if (keybindings.matches(key, "tui.select.confirm") || key.id === "enter") {
				pick();
				return true;
			}
			if (isPasteKey(key, keybindings)) {
				void readClipboardText().then(paste);
				return true;
			}
			const next = editSearch(search(), key);
			if (next) setSearch(next);
			return true;
		};

		return jsxs("col", {
			onKey,
			onPaste,
			children: [
				jsx("picker", {
					title,
					noun: "proveedores",
					size: "md",
					layout: "rows",
					preview: "none",
					placeholder: "Buscar proveedor…",
					query: () => search().text,
					cursor: () => search().cursor,
					items: () =>
						rows().map(choice => ({
							id: choice.id,
							label: choice.label,
							detail: choice.description,
						})),
					selected: () => rows()[highlight()]?.id ?? null,
					empty: () => {
						const query = search().text.trim();
						return query ? `No hay proveedores para "${query}"` : "No hay proveedores";
					},
					actions: [
						{ id: "confirm", label: "Select", keys: ["enter"], primary: true },
						{ id: "close", label: "Close", keys: ["esc"], end: true },
					],
					onSelect: (id: string) => {
						const index = rows().findIndex(choice => choice.id === id);
						if (index >= 0) highlight.set(index);
					},
					onActivate: (id: string) => pick(id),
					onAction: (act: string) => {
						if (act === "confirm") pick();
						else if (act === "close" || act === "cancel") cancel();
					},
				}),
			],
		});
	});
}
