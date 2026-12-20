use oxc_allocator::TakeIn;
use oxc_ast::ast::JSXChild;

use crate::transform::TransformContext;

use common::{directive::Directives, text::is_empty_text};

/// # SAFETY
pub unsafe fn transform_children<'a>(
  directives: &Directives,
  node: &mut JSXChild<'a>,
  context: &TransformContext<'a>,
) {
  unsafe {
    let is_fragment_or_component =
      matches!(node, JSXChild::Fragment(_)) || directives.is_template || directives.is_component;

    if !matches!(&node, JSXChild::Element(_)) && !is_fragment_or_component {
      return;
    }

    let children = match node {
      JSXChild::Element(node) => &mut node.children,
      JSXChild::Fragment(node) => &mut node.children,
      _ => unreachable!(),
    } as *mut oxc_allocator::Vec<JSXChild>;
    let mut i = 0;
    while i < (&*children).len() {
      // Vapor inlines a shorthand `<>` fragment into its parent's children, so SSR has to
      // do the same: a vdom `Fragment` vnode would wrap those children in a range marker
      // that the vapor client template never claims. `v-if` / `v-for` generated fragments
      // carry an inverted span and stay as blocks.
      if context.options.ssr
        && let JSXChild::Fragment(fragment) = &mut (&mut *children)[i]
        && fragment.span.end > fragment.span.start
      {
        let inner = fragment.children.take_in(&context.allocator);
        (&mut *children).splice(i..i + 1, inner);
        continue;
      }
      if is_empty_text(&(&*children)[i]) {
        (&mut *children).remove(i);
        continue;
      }
      context.transform_node(&mut (&mut *children)[i], Some(node));
      i += 1;
    }
  }
}
