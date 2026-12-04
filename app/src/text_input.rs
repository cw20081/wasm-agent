//! Wrapped, multiline-capable text input drawn with GPUI (so: on the canvas, no DOM <input>).
//!
//! Adapted from GPUI's own `examples/input.rs`; additions:
//!   * full-height document editing, undo/redo, tabs, selection and clipboard.
//!   * no credentials, authentication controls or agent commands.
//!
//! Keep the `EntityInputHandler` impl: on the web, typed characters and IME
//! composition reach GPUI through it, not through key bindings.

use std::ops::Range;

use gpui::rgb;
use gpui::{
    App, Bounds, ClipboardItem, Context, CursorStyle, ElementId, ElementInputHandler, Entity,
    EntityInputHandler, EventEmitter, FocusHandle, Focusable, GlobalElementId, LayoutId,
    MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, SharedString,
    StyledText, TextLayout, UTF16Selection, UnderlineStyle, Window, actions, div, fill, prelude::*,
    px, rgba, size,
};
use unicode_segmentation::UnicodeSegmentation;

actions!(
    text_input,
    [
        Backspace,
        Delete,
        Left,
        Right,
        SelectLeft,
        SelectRight,
        SelectAll,
        Home,
        End,
        Paste,
        Cut,
        Copy,
        Submit,
        Newline,
        Up,
        Down, Undo, Redo, Indent
    ]
);

/// Emitted when the user presses Enter inside the input.
pub struct Submitted;

const BULLET: char = '•';

/// Secret fields: trim, because copied keys often carry a trailing newline.
/// Other fields are single-line: newlines become spaces.
fn clean_pasted(text: &str, masked: bool) -> String {
    if masked {
        text.trim().to_owned()
    } else {
        text.replace(['\r', '\n'], " ")
    }
}

pub struct TextInput {
    focus_handle: FocusHandle,
    content: SharedString,
    placeholder: SharedString,
    masked: bool,
    selected_range: Range<usize>,
    selection_reversed: bool,
    marked_range: Option<Range<usize>>,
    last_layout: Option<TextLayout>,
    multiline: bool,
    editor_mode: bool,
    pub read_only: bool,
    undo: Vec<String>,
    redo: Vec<String>,
    history: Vec<String>,
    history_index: Option<usize>,
    draft: String,
    scroll: gpui::ScrollHandle,
    last_bounds: Option<Bounds<Pixels>>,
    is_selecting: bool,
}

impl EventEmitter<Submitted> for TextInput {}

impl TextInput {
    pub fn new(
        cx: &mut Context<Self>,
        placeholder: &'static str,
        initial: &str,
        masked: bool,
    ) -> Self {
        Self {
            focus_handle: cx.focus_handle(),
            content: initial.to_owned().into(),
            placeholder: placeholder.into(),
            masked,
            selected_range: initial.len()..initial.len(),
            selection_reversed: false,
            marked_range: None,
            last_layout: None,
            multiline: false,
            editor_mode: false, read_only:false, undo: Vec::new(), redo: Vec::new(),
            history: Vec::new(),
            history_index: None,
            draft: String::new(),
            scroll: gpui::ScrollHandle::new(),
            last_bounds: None,
            is_selecting: false,
        }
    }

    pub fn editor(mut self) -> Self { self.multiline=true; self.editor_mode=true; self }





    pub fn text(&self) -> &str {
        &self.content
    }

    pub fn set_text(&mut self, text: &str, window: &Window, cx: &mut Context<Self>) {
        self.undo.clear(); self.redo.clear();
        self.content = text.to_owned().into();
        self.selected_range = text.len()..text.len();
        self.selection_reversed = false;
        self.marked_range = None;
        self.last_layout = None;
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }



    /// Show/hide the contents (e.g. to let the user check a typed recovery key).


    // ---- masking: `content` byte offsets  <->  displayed-string byte offsets ----

    fn display_text(&self) -> SharedString {
        if self.masked {
            BULLET
                .to_string()
                .repeat(self.content.chars().count())
                .into()
        } else {
            self.content.clone()
        }
    }

    fn to_display(&self, byte: usize) -> usize {
        if self.masked {
            self.content[..byte].chars().count() * BULLET.len_utf8()
        } else {
            byte
        }
    }

    fn from_display(&self, display_byte: usize) -> usize {
        if self.masked {
            let n = display_byte / BULLET.len_utf8();
            self.content
                .char_indices()
                .nth(n)
                .map_or(self.content.len(), |(i, _)| i)
        } else {
            display_byte
        }
    }

    // ---- actions ----

    fn left(&mut self, _: &Left, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            self.move_to(self.previous_boundary(self.cursor_offset()), window, cx);
        } else {
            self.move_to(self.selected_range.start, window, cx)
        }
    }

    fn right(&mut self, _: &Right, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            self.move_to(self.next_boundary(self.selected_range.end), window, cx);
        } else {
            self.move_to(self.selected_range.end, window, cx)
        }
    }

    fn select_left(&mut self, _: &SelectLeft, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.previous_boundary(self.cursor_offset()), window, cx);
    }

    fn select_right(&mut self, _: &SelectRight, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.next_boundary(self.cursor_offset()), window, cx);
    }

    fn select_all(&mut self, _: &SelectAll, window: &mut Window, cx: &mut Context<Self>) {
        self.move_to(0, window, cx);
        self.select_to(self.content.len(), window, cx)
    }

    fn home(&mut self, _: &Home, window: &mut Window, cx: &mut Context<Self>) {
        let offset=if self.editor_mode {self.content[..self.cursor_offset()].rfind('\n').map(|i|i+1).unwrap_or(0)}else{0};
        self.move_to(offset, window, cx);
    }

    fn end(&mut self, _: &End, window: &mut Window, cx: &mut Context<Self>) {
        let cursor=self.cursor_offset();
        let offset=if self.editor_mode {self.content[cursor..].find('\n').map(|i|cursor+i).unwrap_or(self.content.len())}else{self.content.len()};
        self.move_to(offset, window, cx);
    }

    fn backspace(&mut self, _: &Backspace, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            let prev = self.previous_boundary(self.cursor_offset());
            if self.cursor_offset() == prev {
                return;
            }
            self.select_to(prev, window, cx)
        }
        self.replace_text_in_range(None, "", window, cx)
    }

    fn delete(&mut self, _: &Delete, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            let next = self.next_boundary(self.cursor_offset());
            if self.cursor_offset() == next {
                return;
            }
            self.select_to(next, window, cx)
        }
        self.replace_text_in_range(None, "", window, cx)
    }

    /// Native only. On the web the synchronous clipboard read returns `None`, and binding
    /// ctrl-v would swallow the key so the browser never fires its `paste` event.
    fn record_undo(&mut self) {
        if !self.editor_mode {return;}
        self.undo.push(self.content.to_string()); self.redo.clear();
        while self.undo.len()>100 || self.undo.iter().map(String::len).sum::<usize>()>8*1024*1024 { self.undo.remove(0); }
    }
    fn undo(&mut self, _: &Undo, window: &mut Window, cx: &mut Context<Self>) {
        if self.read_only {return;}
        if let Some(text)=self.undo.pop() {self.redo.push(self.content.to_string());self.restore_edit(text,window,cx);}
    }
    fn redo(&mut self, _: &Redo, window: &mut Window, cx: &mut Context<Self>) {
        if self.read_only {return;}
        if let Some(text)=self.redo.pop() {self.undo.push(self.content.to_string());self.restore_edit(text,window,cx);}
    }
    fn restore_edit(&mut self,text:String,window:&mut Window,cx:&mut Context<Self>) {
        self.content=text.into(); self.selected_range=self.content.len()..self.content.len();
        self.marked_range=None; self.last_layout=None;
        window.notify_text_input_changed(&self.focus_handle); cx.notify();
    }
    fn indent(&mut self,_:&Indent,window:&mut Window,cx:&mut Context<Self>) {self.replace_text_in_range(None,"    ",window,cx);}

    fn paste_action(&mut self, _: &Paste, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.insert_pasted(&text, window, cx);
        }
    }

    fn insert_pasted(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        let cleaned = if self.multiline {
            {let normalized=text.replace("\r\n", "\n").replace('\r', "\n");if self.editor_mode&&self.content.contains("\r\n"){normalized.replace('\n',"\r\n")}else{normalized}}
        } else {
            clean_pasted(text, self.masked)
        };
        self.replace_text_in_range(None, &cleaned, window, cx);
    }

    fn copy(&mut self, _: &Copy, _: &mut Window, cx: &mut Context<Self>) {
        if !self.masked && !self.selected_range.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.content[self.selected_range.clone()].to_string(),
            ));
        }
    }

    fn cut(&mut self, _: &Cut, window: &mut Window, cx: &mut Context<Self>) {
        if !self.masked && !self.selected_range.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.content[self.selected_range.clone()].to_string(),
            ));
            self.replace_text_in_range(None, "", window, cx)
        }
    }

    fn submit(&mut self, _: &Submit, window: &mut Window, cx: &mut Context<Self>) {
        if self.marked_range.is_some() {
            return;
        }
        if !self.editor_mode && self.multiline && !self.content.trim().is_empty() {
            if self
                .history
                .last()
                .is_none_or(|s| s != self.content.as_ref())
            {
                self.history.push(self.content.to_string());
                if self.history.len() > 100 {
                    self.history.remove(0);
                }
            }
            self.history_index = None;
            self.draft.clear();
        }
        if self.editor_mode { self.replace_text_in_range(None, if self.content.contains("\r\n") {"\r\n"} else {"\n"}, window, cx); } else { cx.emit(Submitted); }
    }
    fn newline(&mut self, _: &Newline, window: &mut Window, cx: &mut Context<Self>) {
        if self.multiline && self.marked_range.is_none() {
            self.replace_text_in_range(None, "\n", window, cx);
        }
    }
    fn up(&mut self, _: &Up, window: &mut Window, cx: &mut Context<Self>) {
        if !self.multiline {
            return;
        }
        if self.content[..self.cursor_offset()].contains('\n') {
            self.vertical(-1., window, cx);
            return;
        }
        let index = match self.history_index {
            None => {
                self.draft = self.content.to_string();
                self.history.len().checked_sub(1)
            }
            Some(i) => Some(i.saturating_sub(1)),
        };
        if let Some(i) = index {
            let text = self.history[i].clone();
            self.history_index = Some(i);
            self.set_text(&text, window, cx);
        }
    }
    fn down(&mut self, _: &Down, window: &mut Window, cx: &mut Context<Self>) {
        if !self.multiline {
            return;
        }
        if self.content[self.cursor_offset()..].contains('\n') {
            self.vertical(1., window, cx);
            return;
        }
        if let Some(i) = self.history_index {
            let next = i + 1;
            if next < self.history.len() {
                let text = self.history[next].clone();
                self.history_index = Some(next);
                self.set_text(&text, window, cx);
            } else {
                let text = self.draft.clone();
                self.history_index = None;
                self.set_text(&text, window, cx);
            }
        }
    }
    fn vertical(&mut self, direction: f32, window: &Window, cx: &mut Context<Self>) {
        if let (Some(layout), Some(bounds)) = (&self.last_layout, self.last_bounds) {
            if let Some(position) = layout.position_for_index(self.cursor_offset()) {
                let target = gpui::point(position.x, position.y + px(direction * 24. + 1.));
                let index = layout
                    .index_for_position(target)
                    .unwrap_or_else(|i| i)
                    .min(self.content.len());
                let _ = bounds;
                self.move_to(index, window, cx);
            }
        }
    }

    fn on_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus_handle, cx);
        window.request_virtual_keyboard();
        self.is_selecting = true;
        if event.modifiers.shift {
            self.select_to(self.index_for_mouse_position(event.position), window, cx);
        } else {
            self.move_to(self.index_for_mouse_position(event.position), window, cx)
        }
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.is_selecting = false;
    }

    fn on_mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_selecting {
            self.select_to(self.index_for_mouse_position(event.position), window, cx);
        }
    }

    // ---- selection helpers ----

    fn move_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
        self.selected_range = offset..offset;
        self.selection_reversed = false;
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify()
    }

    fn cursor_offset(&self) -> usize {
        if self.selection_reversed {
            self.selected_range.start
        } else {
            self.selected_range.end
        }
    }

    fn index_for_mouse_position(&self, position: Point<Pixels>) -> usize {
        if self.content.is_empty() {
            return 0;
        }
        let (Some(bounds), Some(line)) = (self.last_bounds.as_ref(), self.last_layout.as_ref())
        else {
            return 0;
        };
        if position.y < bounds.top() {
            return 0;
        }
        if position.y > bounds.bottom() {
            return self.content.len();
        }
        let index = line
            .index_for_position(position)
            .unwrap_or_else(|i| i)
            .min(self.display_text().len());
        self.from_display(index)
    }

    fn select_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
        if self.selection_reversed {
            self.selected_range.start = offset
        } else {
            self.selected_range.end = offset
        };
        if self.selected_range.end < self.selected_range.start {
            self.selection_reversed = !self.selection_reversed;
            self.selected_range = self.selected_range.end..self.selected_range.start;
        }
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify()
    }

    fn offset_from_utf16(&self, offset: usize) -> usize {
        let (mut utf8, mut utf16) = (0, 0);
        for ch in self.content.chars() {
            if utf16 >= offset {
                break;
            }
            utf16 += ch.len_utf16();
            utf8 += ch.len_utf8();
        }
        utf8
    }

    fn offset_to_utf16(&self, offset: usize) -> usize {
        let (mut utf16, mut utf8) = (0, 0);
        for ch in self.content.chars() {
            if utf8 >= offset {
                break;
            }
            utf8 += ch.len_utf8();
            utf16 += ch.len_utf16();
        }
        utf16
    }

    fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
    }

    fn range_from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_from_utf16(range.start)..self.offset_from_utf16(range.end)
    }

    fn previous_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .rev()
            .find_map(|(idx, _)| (idx < offset).then_some(idx))
            .unwrap_or(0)
    }

    fn next_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .find_map(|(idx, _)| (idx > offset).then_some(idx))
            .unwrap_or(self.content.len())
    }
}

impl EntityInputHandler for TextInput {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        if self.masked {
            return None; // never expose a secret field's text to the platform IME layer
        }
        let range = self.range_from_utf16(&range_utf16);
        actual_range.replace(self.range_to_utf16(&range));
        Some(self.content[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.range_to_utf16(&self.selected_range),
            reversed: self.selection_reversed,
        })
    }

    fn set_selected_text_range(
        &mut self,
        range_utf16: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.selected_range = self.range_from_utf16(&range_utf16);
        self.selection_reversed = false;
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify();
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.content.encode_utf16().count())
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked_range.as_ref().map(|r| self.range_to_utf16(r))
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.marked_range = None;
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    /// Web paste lands here (DOM `paste` event -> platform input handler).
    fn paste(&mut self, item: ClipboardItem, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = item.text() {
            self.insert_pasted(&text, window, cx);
        }
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.read_only {return;}
        let normalized;
        let new_text=if self.editor_mode { normalized=new_text.replace("\r\n","\n").replace('\r',"\n");normalized.as_str() } else {new_text};
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or(self.marked_range.clone())
            .unwrap_or(self.selected_range.clone());

        self.record_undo();
        self.content =
            (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..])
                .into();
        self.selected_range = range.start + new_text.len()..range.start + new_text.len();
        self.selection_reversed = false;
        self.marked_range.take();
        window.notify_text_input_changed(&self.focus_handle);
        if !self.editor_mode { self.scroll.scroll_to_bottom(); }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.read_only {return;}
        let normalized;
        let new_text=if self.editor_mode { normalized=new_text.replace("\r\n","\n").replace('\r',"\n");normalized.as_str() } else {new_text};
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or(self.marked_range.clone())
            .unwrap_or(self.selected_range.clone());

        self.record_undo();
        self.content =
            (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..])
                .into();
        self.marked_range =
            (!new_text.is_empty()).then(|| range.start..range.start + new_text.len());

        let insertion_start_utf16 = self.offset_to_utf16(range.start);
        let inserted_len_utf16 = new_text.encode_utf16().count();
        self.selected_range = new_selected_range_utf16
            .map(|sel| {
                self.range_from_utf16(
                    &(insertion_start_utf16 + sel.start.min(inserted_len_utf16)
                        ..insertion_start_utf16 + sel.end.min(inserted_len_utf16)),
                )
            })
            .unwrap_or_else(|| range.start + new_text.len()..range.start + new_text.len());
        self.selection_reversed = false;

        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        _bounds: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let layout = self.last_layout.as_ref()?;
        let range = self.range_from_utf16(&range_utf16);
        let start = layout.position_for_index(self.to_display(range.start))?;
        let end = layout.position_for_index(self.to_display(range.end))?;
        Some(Bounds::new(
            start,
            size(
                if start.y == end.y {
                    (end.x - start.x).max(px(2.))
                } else {
                    px(2.)
                },
                px(24.),
            ),
        ))
    }

    fn selection_bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<Bounds<Pixels>> {
        self.bounds_for_range(range_utf16, bounds, window, cx)
            .into_iter()
            .collect()
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        self.last_bounds?.localize(&point)?;
        let layout = self.last_layout.as_ref()?;
        let utf8 = self.from_display(layout.index_for_position(point).unwrap_or_else(|i| i));
        Some(self.offset_to_utf16(utf8))
    }
}

struct TextElement {
    input: Entity<TextInput>,
}

impl IntoElement for TextElement {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}
impl Element for TextElement {
    type RequestLayoutState = (StyledText, ());
    type PrepaintState = ();
    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }
    fn request_layout(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let input = self.input.read(cx);
        let display = if input.content.is_empty() {
            ui_i18n::t(&input.placeholder).to_owned().into()
        } else {
            input.display_text()
        };
        let mut boundaries = vec![
            0,
            display.len(),
            input.to_display(input.selected_range.start),
            input.to_display(input.selected_range.end),
        ];
        if let Some(r) = &input.marked_range {
            boundaries.extend([input.to_display(r.start), input.to_display(r.end)]);
        }
        boundaries.sort_unstable();
        boundaries.dedup();
        let highlights = boundaries
            .windows(2)
            .filter_map(|p| {
                let r = p[0]..p[1];
                if r.is_empty() {
                    return None;
                }
                let mut style = gpui::HighlightStyle::default();
                if input.content.is_empty() {
                    style.color = Some(rgb(0x7d8b9d).into());
                } else {
                    if r.start >= input.to_display(input.selected_range.start)
                        && r.end <= input.to_display(input.selected_range.end)
                    {
                        style.background_color = Some(rgba(0x599cfc66).into());
                    }
                    if let Some(marked) = &input.marked_range {
                        if r.start >= input.to_display(marked.start)
                            && r.end <= input.to_display(marked.end)
                        {
                            style.underline = Some(UnderlineStyle {
                                color: Some(rgb(0x89b4fa).into()),
                                thickness: px(1.),
                                wavy: false,
                            });
                        }
                    }
                }
                Some((r, style))
            })
            .collect::<Vec<_>>();
        let mut text = StyledText::new(display).with_highlights(highlights);
        let (layout_id, state) = text.request_layout(id, inspector, window, cx);
        (layout_id, (text, state))
    }
    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) {
        state
            .0
            .prepaint(id, inspector, bounds, &mut state.1, window, cx);
    }
    fn paint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        prepaint: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let input = self.input.read(cx);
        let focus = input.focus_handle.clone();
        let cursor = input.to_display(input.cursor_offset());
        let empty = input.selected_range.is_empty();
        window.handle_input(
            &focus,
            ElementInputHandler::new(bounds, self.input.clone()),
            cx,
        );
        state
            .0
            .paint(id, inspector, bounds, &mut state.1, prepaint, window, cx);
        if focus.is_focused(window) && empty {
            if let Some(origin) = state.0.layout().position_for_index(cursor) {
                window.paint_quad(fill(
                    Bounds::new(origin, size(px(2.), px(24.))),
                    rgb(0x89b4fa),
                ));
            }
        }
        self.input.update(cx, |input, _| {
            input.last_layout = Some(state.0.layout().clone());
            input.last_bounds = Some(bounds);
        });
    }
}

impl Render for TextInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let focused = self.focus_handle.is_focused(window);
        div()
            .id("text-input")
            .role(gpui::Role::TextInput)
            .aria_label(ui_i18n::t(&self.placeholder).to_owned())
            .tab_index(0)
            .flex()
            .when(self.editor_mode, |d|d.size_full().min_h_0().font_family("Noto Mono"))
            .key_context("TextInput")
            .track_focus(&self.focus_handle(cx))
            .cursor(CursorStyle::IBeam)
            .on_action(cx.listener(Self::backspace))
            .on_action(cx.listener(Self::delete))
            .on_action(cx.listener(Self::left))
            .on_action(cx.listener(Self::right))
            .on_action(cx.listener(Self::select_left))
            .on_action(cx.listener(Self::select_right))
            .on_action(cx.listener(Self::select_all))
            .on_action(cx.listener(Self::home))
            .on_action(cx.listener(Self::end))
            .on_action(cx.listener(Self::paste_action))
            .on_action(cx.listener(Self::cut))
            .on_action(cx.listener(Self::copy))
            .on_action(cx.listener(Self::submit))
            .on_action(cx.listener(Self::newline))
            .on_action(cx.listener(Self::undo))
            .on_action(cx.listener(Self::redo))
            .on_action(cx.listener(Self::indent))
            .on_action(cx.listener(Self::up))
            .on_action(cx.listener(Self::down))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .line_height(px(24.))
            .text_size(px(16.))
            .text_color(rgb(0xcdd6f4))
            .child(
                div()
                    .id("input-scroll")
                    .min_h(px(44.))
                    .when(self.editor_mode,|d|d.h_full().min_h_0())
                    .when(!self.editor_mode,|d|d.max_h(px(if self.multiline { 164. } else { 44. })))
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .w_full()
                    .px(px(12.))
                    .py(px(10.))
                    .rounded_md()
                    .border_1()
                    .border_color(if focused {
                        rgb(0x89b4fa)
                    } else {
                        rgb(0x45475a)
                    })
                    .bg(rgb(0x151c25))
                    .when(!self.multiline, |d| d.whitespace_nowrap())
                    .when(self.multiline, |d| d.whitespace_normal())
                    .child(TextElement { input: cx.entity() }),
            )
    }
}

impl Focusable for TextInput {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}
