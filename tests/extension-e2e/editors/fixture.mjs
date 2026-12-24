// Mounts real editor libraries on one page, each with its own undo history.
// `window.__editors[name].text()` is the text of the editor's own document
// model: a fix that reached only the page and not the model shows up there.
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState as ProseState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { Schema } from "@tiptap/pm/model";
import { baseKeymap } from "@tiptap/pm/commands";
import { history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";
import Quill from "quill";
import { $getRoot, createEditor as createLexical } from "lexical";
import { registerRichText } from "@lexical/rich-text";
import { createEmptyHistoryState, registerHistory } from "@lexical/history";
import { createElement as h, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { createEditor as createSlate, Node as SlateNode } from "slate";
import { Editable, Slate, withReact } from "slate-react";
import { withHistory } from "slate-history";
import Draft from "draft-js";

const params = new URLSearchParams(location.search);
const place = document.querySelector("#place");
const editors = {};
window.__editors = editors;

function box() {
  const node = document.createElement("div");
  node.className = "box";
  place.append(node);
  return node;
}

// `mount` returns the reader of the editor's own model.
const kinds = {
  prosemirror(node) {
    const view = new EditorView(node, {
      state: ProseState.create({
        schema: new Schema({ nodes: {
          doc: { content: "paragraph+" },
          paragraph: { content: "text*", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
          text: {},
        } }),
        plugins: [history(), keymap({ "Mod-z": undo, "Shift-Mod-z": redo }), keymap(baseKeymap)],
      }),
    });
    return () => view.state.doc.textBetween(0, view.state.doc.content.size, "\n");
  },
  tiptap(node) {
    const editor = new Editor({ element: node, extensions: [StarterKit], content: "" });
    return () => editor.getText({ blockSeparator: "\n" });
  },
  quill(node) {
    const quill = new Quill(node);
    return () => quill.getText().replace(/\n$/, "");
  },
  lexical(node) {
    const root = document.createElement("div");
    root.contentEditable = "true";
    node.append(root);
    const editor = createLexical({ namespace: "fixture", onError: (error) => { throw error; } });
    editor.setRootElement(root);
    registerRichText(editor);
    registerHistory(editor, createEmptyHistoryState(), 300);
    return () => editor.getEditorState().read(() => $getRoot().getTextContent().replace(/\n\n/g, "\n"));
  },
  slate(node) {
    let editor;
    function View() {
      editor = useMemo(() => withHistory(withReact(createSlate())), []);
      const [value] = useState([{ type: "paragraph", children: [{ text: "" }] }]);
      return h(Slate, { editor, initialValue: value }, h(Editable, {
        onKeyDown(event) {
          if (event.key !== "z" || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          if (event.shiftKey) editor.redo(); else editor.undo();
        },
      }));
    }
    createRoot(node).render(h(View));
    return () => editor.children.map((child) => SlateNode.string(child)).join("\n");
  },
  draft(node) {
    let current;
    function View() {
      const [state, setState] = useState(() => Draft.EditorState.createEmpty());
      current = state;
      return h(Draft.Editor, {
        editorState: state,
        onChange: setState,
        handleKeyCommand(command, now) {
          const next = Draft.RichUtils.handleKeyCommand(now, command);
          if (!next) return "not-handled";
          setState(next);
          return "handled";
        },
      });
    }
    createRoot(node).render(h(View));
    return () => current.getCurrentContent().getPlainText("\n");
  },
  // A mail reply: the letter it answers stands quoted under the new text.
  mail(node) {
    const root = document.createElement("div");
    root.contentEditable = "true";
    root.setAttribute("role", "textbox");
    root.setAttribute("aria-label", "Message Body");
    root.innerHTML = '<div id="reply"><br></div><div class="quote">On Monday Ann wrote:<blockquote>'
      + "<div>We goed to the libary. Please anser soon.</div></blockquote></div>";
    node.append(root);
    return () => document.querySelector("#reply")?.textContent.replace(/\u00a0/g, " ") ?? "";
  },
};

for (const name of (params.get("editor") ?? "").split(",").filter(Boolean)) {
  editors[name] = { text: kinds[name](box()) };
}
