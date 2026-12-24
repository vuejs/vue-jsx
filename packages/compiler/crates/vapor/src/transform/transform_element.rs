use oxc_ast::ast::{
  Expression, JSXAttribute, JSXAttributeItem, JSXAttributeName, JSXAttributeValue, JSXChild,
  JSXElement, JSXElementName, JSXExpression, Str,
};
use rustc_hash::FxHashSet as HashSet;
use std::{borrow::Cow, cell::RefCell, mem, rc::Rc};

use napi::{Either, bindgen_prelude::Either3};
use oxc_allocator::{CloneIn, GetAllocator, TakeIn};

use oxc_span::{GetSpan, SPAN, Span};

use crate::{
  generate::prop::collect_dynamic_prop_names,
  ir::{
    component::{IRProp, IRProps, IRPropsDynamicExpression, IRPropsStatic},
    index::{
      BlockIRNode, CreateComponentIRNode, DirectiveIRNode, DynamicFlag, OperationNode, SelectSync,
      SetBlockKeyIRNode, SetDynamicEventsIRNode, SetDynamicPropsIRNode, SetPropIRNode,
      SyncSelectValueIRNode,
    },
  },
  transform::{
    DirectiveTransformResult, GetIndex, GetOrder, NsContext, TransformContext,
    transform_key::resolve_static_key, transform_slot_outlet::transform_slot_outlet,
    transform_transition::transform_transition, v_bind::transform_v_bind, v_html::transform_v_html,
    v_model::transform_v_model, v_on::transform_v_on, v_show::transform_v_show,
    v_text::transform_v_text,
  },
};

use common::{
  check::{
    get_directive_name, get_namespace, is_always_close_tag, is_built_in_directive,
    is_constant_node, is_formatting_tag, is_html_annotation_xml, is_ignore_newline_tag,
    is_known_html_attr, is_native_on, is_void_tag,
  },
  directive::{Directives, resolve_directive, resolve_prop_name},
  dom::is_valid_html_nesting,
  error::ErrorCodes,
  expression::jsx_attribute_value_to_expression,
  html_nesting::{is_special_tag, open_scope, pops_open_descendants},
  patch_flag::VaporSingleRoot,
  text::{camelize, escape_attr_value, get_tag_name},
};

/// # SAFETY
pub unsafe fn transform_element<'a>(
  directives: &mut Directives<'a>,
  context_node: *mut JSXChild<'a>,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
  parent_node: &'a mut JSXChild<'a>,
) -> Option<Box<dyn FnOnce() + 'a>> {
  let JSXChild::Element(node) = (unsafe { &mut *context_node }) else {
    return None;
  };
  // the element's effects are keyed right after its own node, ahead of its
  // children's, however late they register (see `finalize_block`)
  let mut effect_order = *context.order.borrow();
  let get_effect_order = Rc::new(RefCell::new(Box::new(move || {
    effect_order += 1;
    effect_order
  }) as Box<dyn FnMut() -> u64>));
  let mut operation_index = context_block.operation.len() as i32;
  let get_operation_index = Rc::new(RefCell::new(Box::new(move || {
    let current = operation_index;
    operation_index += 1;
    current
  }) as Box<dyn FnMut() -> i32>));

  let tag = directives.tag_name;
  let tag_span = node.opening_element.name.span();
  if tag == "slot" {
    return unsafe {
      transform_slot_outlet(
        directives,
        context_node,
        context,
        context_block,
        get_effect_order,
        get_operation_index,
      )
    };
  } else if is_transition_host(tag) {
    transform_transition(node, context);
  }
  // treat custom elements as components because the template helper cannot
  // resolve them properly; they require creation via createElement
  let use_create_element = directives.use_create_element;
  let custom_element = use_create_element && directives.is_custom_element;
  let is_component = directives.is_component;

  // Resolve this element's namespace (0 = HTML, 1 = SVG, 2 = MathML) from the
  // enclosing element, so components and custom elements that fall back to
  // plain elements at runtime are created in the right namespace
  // (https://github.com/vuejs/core/pull/15451). The context is installed before
  // the children are visited and the parent restored on exit (see below).
  //
  // The parent is taken from `context.ns` rather than `parent_node`,
  // because directives like `v-if`/`v-for` wrap the element in a synthetic
  // fragment, which would lose the real parent tag.
  let parent = *context.ns.borrow();
  let ns = get_namespace(tag, parent.tag, parent.ns, parent.is_html_annotation_xml);
  *context.ns.borrow_mut() = NsContext {
    tag: Some(tag),
    ns,
    parent_ns: parent.ns,
    is_html_annotation_xml: is_html_annotation_xml(node),
  };

  let static_key = resolve_static_key(directives, context);

  // If the element is a component, we need to isolate its slots context.
  // This ensures that slots defined for this component are not accidentally
  // inherited by its children components.
  let mut parent_slots = None;
  if is_component {
    parent_slots = Some(context_block.slots.drain(..).collect::<Vec<_>>());
  }

  // The group creates its wrapper element at runtime: it takes the namespace
  // the parser gives an element of that tag in its place. One the tag name
  // decides holds for that tag only, and is the DOM's.
  let is_transition_group = matches!(tag, "TransitionGroup" | "VaporTransitionGroup");
  let wrapper_ns = if is_transition_group {
    if ns != 0 {
      Some((ns, None))
    } else {
      let wrapper_tag = node.opening_element.attributes.iter().find_map(|item| {
        let JSXAttributeItem::Attribute(attr) = item else {
          return None;
        };
        let JSXAttributeName::Identifier(name) = &attr.name else {
          return None;
        };
        if name.name != "tag" {
          return None;
        }
        let Some(JSXAttributeValue::StringLiteral(value)) = &attr.value else {
          return None;
        };
        value.value.as_str()
      });
      wrapper_tag.and_then(|wrapper_tag| {
        let ns = get_namespace(wrapper_tag, None, ns, false);
        (ns != 0).then_some((ns, Some(wrapper_tag)))
      })
    }
  } else {
    None
  };

  let context_block_ptr = context_block as *mut BlockIRNode;
  let has_v_show = directives.v_show.is_some();
  let single_root = context.is_single_root(parent_node);
  let element_ptr: *const JSXElement = &**node;
  let props_result = build_props(
    directives,
    node,
    context,
    unsafe { &mut *context_block_ptr },
    is_component,
    false,
    Rc::clone(&get_effect_order),
    Rc::clone(&get_operation_index),
  );
  let child_effect_start = unsafe { &*context_block_ptr }.effect.len();

  Some(Box::new(move || {
    if is_component {
      // Upstream `singleRoot || (context.isSlotRoot && !useCreateElement &&
      // VaporSingleRoot.SLOT)`: the single root of a slot body layers under
      // the single root of a component template
      let root = if single_root {
        1
      } else if *context.is_slot_root.borrow() && !use_create_element {
        VaporSingleRoot::SLOT as i32
      } else {
        0
      };
      transform_component_element(
        tag,
        tag_span,
        props_result,
        static_key,
        root,
        use_create_element,
        custom_element,
        ns,
        wrapper_ns,
        context,
        context_block,
        Rc::clone(&get_operation_index),
      );
    } else {
      transform_native_element(
        tag,
        props_result,
        static_key,
        single_root,
        has_v_show,
        ns,
        context,
        context_block,
        parent_node,
        unsafe { &*element_ptr },
        child_effect_start,
        Rc::clone(&get_effect_order),
        Rc::clone(&get_operation_index),
      );
    }

    if let Some(parent_slots) = parent_slots {
      unsafe { &mut *context_block_ptr }.slots = parent_slots;
    }
    *context.ns.borrow_mut() = parent;
  }))
}

// keys cannot be a part of the template and need to be set dynamically
static DYNAMIC_KEYS: [&str; 5] = [
  "indeterminate",
  // media element playback state
  "volume",
  "playbackRate",
  "defaultPlaybackRate",
  "currentTime",
];

static INPUT_VALUE_DEP_KEYS: [&str; 4] = ["type", "min", "max", "step"];

// Props the template string cannot carry, so they have to be applied by a
// runtime prop setter instead:
// - `innerHTML` / `textContent` are dom properties that set the element's
//   content; as a content attribute they would only sit on the element and
//   the content would never be written
// - `<textarea>` / `<select>` ignore a `value` content attribute, the value
//   only takes effect as a dom property
// - camelCase dom properties like `defaultValue`, which the parser would
//   lowercase into a dead attribute outside svg (but not `tabIndex`)
pub(super) fn is_runtime_only_prop(tag: &str, key: &str, ns: i32) -> bool {
  matches!(key, "innerHTML" | "textContent")
    || (key == "value" && (tag == "textarea" || tag == "select"))
    || (ns != 1
      && key
        .find(|c: char| !c.is_ascii_lowercase())
        .is_some_and(|index| index > 0 && key.as_bytes()[index].is_ascii_uppercase())
      && !is_known_html_attr(&key.to_ascii_lowercase()))
}

// A select's value only takes effect once its options exist, so unlike an
// input's it is applied after the children are rendered (#1318).
pub(super) fn is_select_value_key(key: &Expression, modifier: Option<&str>) -> bool {
  matches!(key, Expression::StringLiteral(key) if key.value == "value")
    && (modifier.is_none() || modifier == Some("."))
}

// Props that change the select's option set or selection state: a select
// with one of them bound cannot delegate syncing to its option list.
fn is_select_state_prop(key: &str) -> bool {
  matches!(
    key.to_ascii_lowercase().as_str(),
    "multiple" | "size" | "selectedindex" | "innerhtml" | "innertext" | "textcontent" | "length"
  )
}

fn is_select_state_prop_key(key: &Expression) -> bool {
  matches!(key, Expression::StringLiteral(key) if is_select_state_prop(key.value.as_str().unwrap_or_default()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SelectBinding {
  Model,
  Value,
}

// A select can delegate re-syncing to a local v-for option list only when it
// has no other reactive way to change its selection. Returns `Owner` when the
// select has to re-sync itself, `Local` when its option list notifies it.
fn is_select_fallthrough_root(single_root: bool, context: &TransformContext) -> bool {
  single_root || *context.is_slot_root.borrow() || *context.is_transition_template_chain.borrow()
}

fn attribute_directive_name(name: &JSXAttributeName) -> String {
  match name {
    JSXAttributeName::Identifier(name) => {
      let raw = name.name.as_str();
      let base = resolve_prop_name(raw)[0];
      get_directive_name(base).to_string()
    }
    JSXAttributeName::NamespacedName(name) => {
      get_directive_name(name.namespace.name.as_str()).to_string()
    }
  }
}

fn has_model_directive(node: &JSXElement) -> bool {
  node
    .opening_element
    .attributes
    .iter()
    .any(|item| match item {
      JSXAttributeItem::Attribute(attr) => attribute_directive_name(&attr.name) == "model",
      _ => false,
    })
}

// Props that let a root select receive a value via fallthrough attrs or make
// its selection depend on non-prop state (v-show, custom directives, refs).
fn has_fallthrough_sync_trigger(node: &JSXElement) -> bool {
  node.opening_element.attributes.iter().any(|item| {
    let JSXAttributeItem::Attribute(attr) = item else {
      return false;
    };
    let dir_name = attribute_directive_name(&attr.name);
    if dir_name == "show" {
      return true;
    }
    if dir_name == "bind" {
      // `:ref="el"` in template syntax; local spells it `ref={el}`
      let is_ref = match &attr.name {
        JSXAttributeName::Identifier(name) => resolve_prop_name(name.name.as_str())[0] == "ref",
        JSXAttributeName::NamespacedName(name) => name.name.name.as_str() == "ref",
      };
      return is_ref && matches!(attr.value, Some(JSXAttributeValue::ExpressionContainer(_)));
    }
    !is_built_in_directive(dir_name.as_str())
  })
}

pub(super) fn option_has_custom_directive(option: &JSXElement) -> bool {
  option.opening_element.attributes.iter().any(|item| {
    let JSXAttributeItem::Attribute(attr) = item else {
      return false;
    };
    let dir_name = attribute_directive_name(&attr.name);
    !is_built_in_directive(dir_name.as_str())
  })
}

// Whether the operation carries an element reference (upstream `'element' in
// operation`); block operations reference their own id instead.
fn operation_element(operation: &OperationNode) -> Option<i32> {
  match operation {
    OperationNode::SetText(operation) => Some(operation.element),
    OperationNode::SetProp(operation) => Some(operation.element),
    OperationNode::SyncSelectValue(operation) => Some(operation.element),
    OperationNode::SetDynamicProps(operation) => Some(operation.element),
    OperationNode::SetDynamicEvents(operation) => Some(operation.element),
    OperationNode::SetNodes(operation) => Some(operation.element),
    OperationNode::SetHtml(operation) => Some(operation.element),
    OperationNode::SetEvent(operation) => Some(operation.element),
    OperationNode::SetTemplateRef(operation) => Some(operation.element),
    OperationNode::Directive(operation) => Some(operation.element),
    OperationNode::SetBlockKey(operation) => Some(operation.element),
    _ => None,
  }
}

// Run before registering the select's own prop effects. A constant option
// value may need a setter to keep its type but has no reactive effect.
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_select_sync<'a>(
  node: &JSXElement<'a>,
  context: &'a TransformContext<'a>,
  context_block: &mut BlockIRNode<'a>,
  binding: SelectBinding,
  single_root: bool,
  child_effect_start: usize,
) -> Option<SelectSync> {
  // Roots can receive selection props via fallthrough.
  if is_select_fallthrough_root(single_root, context) {
    return Some(SelectSync::Owner);
  }
  for item in &node.opening_element.attributes {
    match item {
      JSXAttributeItem::SpreadAttribute(_) => return Some(SelectSync::Owner),
      JSXAttributeItem::Attribute(attr) => match &attr.name {
        JSXAttributeName::NamespacedName(name) => {
          let dir_name = get_directive_name(name.namespace.name.as_str());
          let arg = name.name.name.as_str();
          match dir_name {
            "bind" => {
              let key = camelize(Cow::Borrowed(arg));
              if is_select_state_prop(key.as_ref())
                || (binding == SelectBinding::Model && arg == "value")
              {
                return Some(SelectSync::Owner);
              }
            }
            "html" | "text" => return Some(SelectSync::Owner),
            "model" if binding != SelectBinding::Model => return Some(SelectSync::Owner),
            _ if !is_built_in_directive(dir_name) => return Some(SelectSync::Owner),
            _ => {}
          }
        }
        JSXAttributeName::Identifier(name) => {
          let raw = name.name.as_str();
          let split = resolve_prop_name(raw);
          let base = split[0];
          let modifiers = &split[1..];
          let dir_name = get_directive_name(base);
          if dir_name == "bind" {
            if base == "v-bind" {
              // v-bind={attrs}
              return Some(SelectSync::Owner);
            }
            // A static attribute is not a directive: it cannot change the
            // selection at runtime.
            let dynamic = matches!(attr.value, Some(JSXAttributeValue::ExpressionContainer(_)));
            if raw.starts_with("v-") || dynamic {
              let key = if modifiers.contains(&"camel") {
                camelize(Cow::Borrowed(base))
              } else {
                Cow::Borrowed(base)
              };
              if is_select_state_prop(key.as_ref())
                || (binding == SelectBinding::Model && key.as_ref() == "value")
              {
                return Some(SelectSync::Owner);
              }
            }
          } else if dir_name == "html" || dir_name == "text" {
            return Some(SelectSync::Owner);
          } else if dir_name == "model" {
            if binding != SelectBinding::Model {
              return Some(SelectSync::Owner);
            }
          } else if !is_built_in_directive(dir_name) {
            return Some(SelectSync::Owner);
          }
        }
      },
    }
  }

  if !context_block.dynamic.has_dynamic_child {
    return None;
  }
  // Child effects register before the select's own props (and their effects).
  let first = if child_effect_start < context_block.effect.len() {
    context_block.effect.get(child_effect_start)
  } else {
    None
  };
  if let Some(first) = first
    && let Some(operation) = first.operations.first()
  {
    let same_element = operation_element(operation)
      .zip(context_block.dynamic.id)
      .is_some_and(|(element, id)| element == id);
    if !same_element {
      return Some(SelectSync::Owner);
    }
  }

  let mut list_index = None;
  for (i, child) in context_block.dynamic.children.iter().enumerate() {
    if child.has_dynamic_child {
      return Some(SelectSync::Owner);
    }
    if child.operation.is_none() && child.id.is_none() {
      continue;
    }
    // Custom directives can install their own effects outside the row's
    // generated code, so the list cannot notify us of all option changes.
    if !child.is_option {
      return Some(SelectSync::Owner);
    }
    if let Some(operation) = &child.operation {
      let is_candidate = matches!(
        operation.as_ref(),
        OperationNode::For(for_node) if !for_node.component
      ) && !child.option_has_element_child;
      if list_index.is_some() || !is_candidate {
        return Some(SelectSync::Owner);
      }
      list_index = Some(i);
    }
  }
  if let Some(index) = list_index {
    let select_id = context.reference(&mut context_block.dynamic);
    if let Some(OperationNode::For(for_node)) = context_block.dynamic.children[index]
      .operation
      .as_deref_mut()
    {
      for_node.render.select = Some(select_id);
    }
    return Some(SelectSync::Local);
  }
  None
}

fn is_class_key(key: &Expression) -> bool {
  matches!(
    key,
    Expression::StringLiteral(key) if {
      let name = key.value.as_str().unwrap_or_default();
      name.eq_ignore_ascii_case("class") || name.eq_ignore_ascii_case("classname")
    }
  )
}

#[allow(clippy::too_many_arguments)]
pub fn transform_native_element<'a>(
  tag: &'a str,
  props_result: PropsResult<'a>,
  static_key: Option<Expression<'a>>,
  single_root: bool,
  has_v_show: bool,
  ns: i32,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
  parent_node: &'a mut JSXChild<'a>,
  node: &JSXElement<'a>,
  child_effect_start: usize,
  get_effect_order: GetOrder<'a>,
  get_operation_index: GetIndex<'a>,
) {
  // SVG-ness comes from the namespace, not the tag name: elements like `<a>`
  // exist in both namespaces and take different prop helpers per namespace.
  let is_svg = ns == 1;
  let is_select = tag == "select";
  let child_effect_end = context_block.effect.len();
  let mut has_select_value = is_select && matches!(&props_result.props, Either::A(_));
  // Match VDOM's FULL_PROPS updates even when a literal spread was expanded.
  let has_dynamic_keys = is_select
    && node
      .opening_element
      .attributes
      .iter()
      .any(|item| match item {
        JSXAttributeItem::SpreadAttribute(_) => true,
        JSXAttributeItem::Attribute(attr) => matches!(
          &attr.name,
          JSXAttributeName::Identifier(name)
            if matches!(name.name.as_str(), "v-on" | "v-bind")
        ),
      });
  let mut template = format!("<{tag}");

  // v-model's option-list resolution needs the transformed children, so it
  // runs here rather than while the directive is transformed.
  if is_select && has_model_directive(node) {
    let select_id = context_block.dynamic.id;
    let has_model = context_block.operation.iter().any(|operation| {
      matches!(
        operation,
        OperationNode::Directive(directive)
          if directive.builtin && directive.name == "model" && Some(directive.element) == select_id
      )
    });
    if has_model {
      let local_select = !*context.in_v_once.borrow()
        && resolve_select_sync(
          node,
          context,
          context_block,
          SelectBinding::Model,
          single_root,
          child_effect_start,
        ) != Some(SelectSync::Owner);
      for operation in &mut context_block.operation {
        if let OperationNode::Directive(directive) = operation
          && directive.builtin
          && directive.name == "model"
          && Some(directive.element) == select_id
        {
          directive.local_select = local_select;
        }
      }
    }
  }

  match props_result.props {
    Either::A(props) => {
      let element = context.reference(&mut context_block.dynamic);
      /* dynamic props */
      let names = collect_dynamic_prop_names(&props).unwrap_or_default();
      context.register_effect(
        context_block,
        *context.in_v_once.borrow(),
        OperationNode::SetDynamicProps(SetDynamicPropsIRNode {
          set_dynamic_props: true,
          props,
          element,
          is_svg,
        }),
        Some(get_effect_order),
        Some(Rc::clone(&get_operation_index)),
      );
      // v-once already sets these props after the children
      if is_select && !*context.in_v_once.borrow() {
        context.register_ordered_effect(
          context_block,
          OperationNode::SyncSelectValue(SyncSelectValueIRNode { element, names }),
          None,
          true,
        );
      }
    }
    Either::B(mut props) => {
      let value_prop_index = if is_select {
        props
          .iter()
          .position(|prop| is_select_value_key(&prop.key, prop.modifier))
      } else {
        None
      };
      let select_sync = if is_select
        && value_prop_index.is_some()
        && !*context.in_v_once.borrow()
        && (has_dynamic_keys
          || !props[value_prop_index.unwrap()]
            .values
            .iter()
            .all(is_constant_node))
      {
        resolve_select_sync(
          node,
          context,
          context_block,
          SelectBinding::Value,
          single_root,
          child_effect_start,
        )
      } else {
        None
      };
      if let Some(index) = value_prop_index {
        has_select_value = is_select;
        let value_prop = props.remove(index);
        props.push(value_prop);
      }
      let value_prop_index = value_prop_index.map(|_| props.len() - 1);
      // Native event bindings on svg elements need the runtime value to choose
      // prop vs attr, and one call per element keeps the dynamic prop cache
      // shared by these keys.
      let mut native_on_props = vec![];
      let mut has_effect = false;
      let mut has_class_effect = false;
      let mut has_value_dep = false;
      let class_prop_count = props.iter().filter(|p| is_class_key(&p.key)).count();
      for (prop_index, prop) in props.into_iter().enumerate() {
        let values = &prop.values;
        let is_class_prop =
          matches!(&prop.key, Expression::StringLiteral(key) if key.value == "class");
        // A single class binding goes through setClass instead of setClassName:
        // its cached value replaces the flag bits. Keep the initial write if
        // another prop can also set the class.
        let class_toggle = class_prop_count == 1 && prop.modifier.is_none() && is_class_prop;
        // like vdom, set value after the other props since it can depend on
        // them, e.g. min/max of a range input (#2325, #4024)
        let is_value_prop = tag == "input"
          && prop.modifier.is_none()
          && matches!(&prop.key, Expression::StringLiteral(key) if key.value == "value");
        let is_select_value = is_select && value_prop_index == Some(prop_index);
        // A v-show on a non-root element reads its display back off the element
        // when hydrating, which only a style bound at runtime provides: a folded
        // style never sets `$sty`, and the server's `display: none` would
        // replace the authored one for good. A root's style comes with the
        // template meta, so it can stay folded.
        let binds_style = has_v_show
          && !single_root
          && matches!(&prop.key, Expression::StringLiteral(key) if key.value == "style");
        if let Expression::StringLiteral(key) = &prop.key
          && values.len() == 1
          // `.prop` forces a dom property, which a content attribute in the
          // template string is not; `.attr` (`^`) does mean the attribute and
          // can still be folded
          && prop.modifier != Some(".")
          && let Some(Expression::StringLiteral(first_value)) = values.first()
          && !DYNAMIC_KEYS.contains(&key.value.as_str().unwrap_or_default())
          && !is_runtime_only_prop(tag, key.value.as_str().unwrap_or_default(), ns)
          && !(is_value_prop && has_value_dep)
          && !binds_style
        {
          template += " ";
          let value = first_value.value.as_str().unwrap_or_default();
          template += key.value.as_str().unwrap_or_default();

          if !value.is_empty() {
            // The attribute value can remain unquoted if it doesn't contain ASCII whitespace
            // or any of " ' ` = < or >.
            // https://html.spec.whatwg.org/multipage/introduction.html#intro-early-example
            let needs_quotes = value.contains(|c: char| {
              c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '=' | '<' | '>')
            });
            // The template is parsed as HTML again at runtime, so a decoded
            // value has to be escaped back to survive that round trip.
            let value = escape_attr_value(value);
            template += &if needs_quotes {
              format!(r#"="{}""#, value)
            } else {
              format!("={}", value)
            };
          }
        } else if prop.modifier.is_none()
          && matches!(&prop.key, Expression::StringLiteral(key) if is_native_on(key.value.as_str().unwrap_or_default()))
        {
          native_on_props.push(prop);
        } else {
          if tag == "input"
            && let Expression::StringLiteral(key) = &prop.key
            && INPUT_VALUE_DEP_KEYS.contains(&key.value.as_str().unwrap_or_default())
          {
            has_value_dep = true;
          }
          let element = context.reference(&mut context_block.dynamic);
          let is_operation = context.is_operation(values.iter().collect());
          let is_effect = !is_operation
            || (is_value_prop && has_effect)
            // Keep a static className after a preceding dynamic class.
            || (has_class_effect
              && matches!(&prop.key, Expression::StringLiteral(key) if key.value == "className"));
          let operation = OperationNode::SetProp(SetPropIRNode {
            set_prop: true,
            prop,
            element,
            tag,
            is_svg,
            class_toggle,
            select_sync: if is_select_value { select_sync } else { None },
          });
          if is_select_value && !*context.in_v_once.borrow() {
            // like vdom, set a select's value after its children, since it
            // needs the options to be rendered (#1318); a constant value
            // still keeps its sorted position as a one-time effect
            context.register_ordered_effect(context_block, operation, None, is_operation);
          } else {
            context.register_effect(
              context_block,
              !is_effect,
              operation,
              Some(Rc::clone(&get_effect_order)),
              Some(Rc::clone(&get_operation_index)),
            );
            has_effect = has_effect || is_effect;
            if is_class_prop {
              has_class_effect = is_effect;
            }
          }
        }
      }

      if !native_on_props.is_empty() {
        let values = native_on_props
          .iter()
          .flat_map(|prop| prop.values.iter())
          .collect::<Vec<_>>();
        let element = context.reference(&mut context_block.dynamic);
        context.register_effect(
          context_block,
          context.is_operation(values),
          OperationNode::SetDynamicProps(SetDynamicPropsIRNode {
            set_dynamic_props: true,
            props: vec![Either3::A(native_on_props)],
            element,
            is_svg,
          }),
          Some(get_effect_order),
          Some(Rc::clone(&get_operation_index)),
        );
      }
      // A root select without its own dynamic value binding can still receive
      // one via fallthrough attrs and re-sync when its own effects update.
      if is_select
        && select_sync.is_none()
        && !*context.in_v_once.borrow()
        && is_select_fallthrough_root(single_root, context)
        && !has_model_directive(node)
        && (context_block.dynamic.has_dynamic_child
          || context_block.effect.len() > *context.effect_index.borrow()
          || has_fallthrough_sync_trigger(node))
      {
        let element = context.reference(&mut context_block.dynamic);
        context.register_operation(
          context_block,
          OperationNode::SyncSelectValue(SyncSelectValueIRNode {
            element,
            names: Vec::new(),
          }),
          None,
        );
      }
    }
  }

  // Lifted bindings run after the final value. Keep options and props
  // affecting selection in order, but allow unrelated class selectors.
  if has_select_value && *context.in_v_for.borrow() > 0 {
    let effect_index = *context.effect_index.borrow();
    for i in effect_index..context_block.effect.len() {
      let is_child_effect = i >= child_effect_start && i < child_effect_end;
      let effect = &mut context_block.effect[i];
      if is_child_effect
        || effect.operations.iter().any(|operation| match operation {
          OperationNode::SetDynamicProps(_) => true,
          OperationNode::SetProp(operation) => is_select_state_prop_key(&operation.prop.key),
          _ => false,
        })
      {
        effect.no_lift = true;
      }
    }
  }

  // The template string is parsed as HTML again at runtime, which drops the
  // first newline after the start tag a second time - double it to compensate.
  let mut children = context.children_template.borrow().join("");
  if ns == 0
    && is_ignore_newline_tag(tag)
    && (children.starts_with('\n') || children.starts_with("\r\n"))
  {
    children.insert(0, '\n');
  }
  template += &format!(">{children}");
  if !is_void_tag(tag) && !can_omit_end_tag(tag, parent_node, context) {
    template += &format!("</{}>", tag)
  }

  *context.template_root.borrow_mut() = single_root;

  // An element the parser would not place under its parent (`keeps_in_template`,
  // decided by `transform_children`) gets a template of its own, so does one a
  // component parent cannot hold: its parent registers it like any other child,
  // but it must stay off the static path - the server renders it in place, and
  // the browser's parser drops or moves it, so only the non-static hydration
  // path can recreate it (`<my-el><td>`). The parent check runs again here on
  // the tag the element's own transforms left behind.
  let scope = *context.template_scope.borrow();
  if parent_cannot_hold(parent_node, tag)
    || (scope & open_scope::SHARED == 0 && parent_hosts_template(parent_node, context))
  {
    let dynamic = &mut context_block.dynamic;
    context.reference(dynamic);
    dynamic.template = Some(context.push_template(template, ns, false));
    dynamic.flags = dynamic.flags | DynamicFlag::NonTemplate as i32 | DynamicFlag::Insert as i32;
  } else {
    *context.template.borrow_mut() = format!("{}{}", context.template.borrow(), template);
  }

  if let Some(static_key) = static_key {
    let dynamic = &mut context_block.dynamic;
    let element = context.reference(dynamic);
    context.register_operation(
      context_block,
      OperationNode::SetBlockKey(SetBlockKeyIRNode {
        element,
        value: static_key,
      }),
      Some(Rc::clone(&get_operation_index)),
    );
  }
}

pub fn get_child_template_close_tags<'a>(
  tag: &'a str,
  parent_node: Option<&JSXChild<'a>>,
  context: &TransformContext<'a>,
) -> (HashSet<&'a str>, bool) {
  let inherited_tags = context.template_close_tags.borrow().clone();
  let inherited_blocks = *context.template_close_blocks.borrow();
  let Some(parent_node) = parent_node else {
    return (inherited_tags, inherited_blocks);
  };
  if tag.is_empty() || is_void_tag(tag) || can_omit_end_tag(tag, parent_node, context) {
    return (inherited_tags, inherited_blocks);
  }

  let mut tags = inherited_tags;
  tags.insert(tag);
  // an end tag that pops its open descendants closes everything an outer one
  // could not, so the inherited state ends here
  (tags, !pops_open_descendants(tag))
}

/// Whether the parent element cannot hold `tag` at all, regardless of what is
/// still open above it (`html_nesting::keeps_in_template`).
fn parent_cannot_hold(parent_node: &JSXChild<'_>, tag: &str) -> bool {
  if let JSXChild::Element(parent_node) = parent_node
    && let JSXElementName::Identifier(name) = &parent_node.opening_element.name
  {
    return !is_valid_html_nesting(&name.name, tag);
  }
  false
}

/// Whether the parent writes its children into a template string, i.e. is a
/// plain element rather than a component, custom element or `<template>`.
/// `transform_children` restores the parent's directives before the exit
/// callbacks run, so `parent_directives` holds them here; `parent_node` is what
/// rules out the fragment a `v-if` or `v-for` wraps a branch in, which is
/// re-transformed with its own directives still installed.
fn parent_hosts_template(parent_node: &JSXChild<'_>, context: &TransformContext<'_>) -> bool {
  if !matches!(parent_node, JSXChild::Element(_)) {
    return false;
  }
  let parent = &*context.parent_directives.borrow();
  !parent.is_component && !parent.tag_name.is_empty() && parent.tag_name != "template"
}

fn can_omit_end_tag<'a>(
  tag: &str,
  parent_node: &JSXChild<'a>,
  context: &TransformContext<'a>,
) -> bool {
  // Elements that start a template of their own (roots, block roots, children
  // of fragments / `<template>` / components / createElement, or elements split
  // out by `keeps_in_template`) can always omit their closing tag
  if *context.template_scope.borrow() & open_scope::SHARED == 0 {
    return true;
  }

  let template_close_tags = context.template_close_tags.borrow();
  let template_close_blocks = *context.template_close_blocks.borrow();
  if (!template_close_tags.is_empty()
    && (template_close_tags.contains(tag)
      // `</form>` goes through the form element pointer and removes only the
      // form element itself, so an element inside a form whose end tag is
      // emitted has to close itself or it swallows the form's next sibling
      || template_close_tags.contains("form")
      // `</li>` is ignored while a nested `<ul>` or `<ol>` is still open
      // (list item scope), so the next `<li>` would land in the nested list
      || (template_close_tags.contains("li") && matches!(tag, "ul" | "ol"))
      || is_always_close_tag(tag)
      || is_formatting_tag(tag)))
    || (template_close_blocks && is_special_tag(tag))
  {
    return false;
  }

  // Elements in the alwaysClose list cannot have their end tags omitted
  // unless they are on the rightmost path.
  if is_always_close_tag(tag) && !*context.is_on_rightmost_path.borrow() {
    return false;
  }

  // Formatting tags and same-name nested tags require explicit closing
  // unless on the rightmost path of the tree:
  // - Formatting tags: https://html.spec.whatwg.org/multipage/parsing.html#reconstruct-the-active-formatting-elements
  // - Same-name tags: parent's close tag would incorrectly close the child
  // - Children of a foreign parent in another namespace (e.g. HTML inside
  //   `<foreignObject>`): parent's close tag would not close the child
  if is_formatting_tag(tag)
    || if let JSXChild::Element(parent_node) = parent_node {
      let ns = *context.ns.borrow();
      get_tag_name(parent_node, context.options) == tag
        || (ns.parent_ns != 0 && ns.ns != ns.parent_ns)
    } else {
      false
    }
  {
    return *context.is_on_rightmost_path.borrow();
  }

  *context.is_last_effective_child.borrow()
}

#[allow(clippy::too_many_arguments)]
pub fn transform_component_element<'a>(
  tag: &'a str,
  tag_span: Span,
  props_result: PropsResult<'a>,
  static_key: Option<Expression<'a>>,
  // 1 = the single root of a component template, 2 = `VaporSingleRoot::SLOT`
  root: i32,
  use_create_element: bool,
  custom_element: bool,
  ns: i32,
  wrapper_ns: Option<(i32, Option<&'a str>)>,
  context: &'a TransformContext<'a>,
  context_block: &mut BlockIRNode<'a>,
  get_operation_index: GetIndex<'a>,
) {
  let ast = context.ast;
  let dynamic = &mut context_block.dynamic;
  dynamic.flags = dynamic.flags | DynamicFlag::NonTemplate as i32 | DynamicFlag::Insert as i32;
  let id = context.reference(dynamic);

  let mut props = match props_result.props {
    Either::A(props) => props,
    Either::B(props) => vec![Either3::A(props)],
  };

  // KeepAlive needs the explicit key before the component is created.
  if let Some(static_key) = &static_key
    && !use_create_element
  {
    let key_prop = IRProp {
      key: Expression::new_string_literal(SPAN, Str::new_const("key"), None, ast),
      to_display_string: false,
      modifier: None,
      runtime_camelize: false,
      handler: false,
      handler_modifiers: None,
      model: false,
      model_modifiers: None,
      values: vec![static_key.clone_in(context.ast.allocator())],
      dynamic: false,
      normalize: None,
    };
    match props.first_mut() {
      Some(Either3::A(static_props)) => static_props.push(key_prop),
      _ => props.insert(0, Either3::A(vec![key_prop])),
    }
  }

  dynamic.operation = Some(Box::new(OperationNode::CreateComponent(
    CreateComponentIRNode {
      create_component: true,
      id,
      tag,
      tag_span,
      props,
      asset: false,
      root,
      slots: mem::take(&mut context_block.slots),
      once: *context.in_v_once.borrow(),
      use_create_element,
      custom_element,
      ns,
      wrapper_ns,
      parent: None,
      anchor: None,
      append_index: None,
      operation_index: Some(*context.operation_index.borrow()),
      effect_index: Some(*context.order.borrow()),
    },
  )));

  if let Some(static_key) = static_key
    && use_create_element
  {
    context.register_operation(
      context_block,
      OperationNode::SetBlockKey(SetBlockKeyIRNode {
        element: id,
        value: static_key,
      }),
      Some(Rc::clone(&get_operation_index)),
    );
  }
}

pub struct PropsResult<'a> {
  pub dynamic: bool,
  pub props: Either<Vec<IRProps<'a>>, IRPropsStatic<'a>>,
  pub name_prop: Option<&'a mut JSXAttribute<'a>>,
}

#[allow(clippy::too_many_arguments)]
pub fn build_props<'a>(
  directives: &Directives<'a>,
  node: &'a mut JSXElement<'a>,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
  is_component: bool,
  collect_name: bool,
  get_effect_order: GetOrder<'a>,
  get_operation_index: GetIndex<'a>,
) -> PropsResult<'a> {
  let node = node as *mut JSXElement;
  let props = &mut (unsafe { &mut *node }).opening_element.attributes;
  let mut name_prop = None;
  if props.is_empty() {
    return PropsResult {
      dynamic: false,
      props: Either::B(vec![]),
      name_prop: None,
    };
  }

  let mut dynamic_args: Vec<IRProps> = vec![];
  let mut results: Vec<DirectiveTransformResult> = vec![];

  for prop in props {
    match prop {
      JSXAttributeItem::SpreadAttribute(prop) => {
        let value = prop.argument.take_in(&context.allocator);
        if !results.is_empty() {
          dynamic_args.push(Either3::A(dedupe_properties(results)));
          results = vec![];
        }
        dynamic_args.push(Either3::C(IRPropsDynamicExpression {
          value,
          handler: false,
        }));
        continue;
      }
      JSXAttributeItem::Attribute(prop) => {
        if let Some(JSXAttributeValue::ExpressionContainer(value)) = &prop.value
          && matches!(value.expression, JSXExpression::EmptyExpression(_))
        {
          continue;
        }
        let span = prop.span;
        let prop_name = prop.name.get_identifier().name;
        if prop_name.eq("v-on") {
          // v-on={obj}
          if let Some(prop_value) = &mut prop.value
            && let Some(value) = jsx_attribute_value_to_expression(prop_value, context.ast)
          {
            if is_component || directives.merges_listeners {
              if !results.is_empty() {
                dynamic_args.push(Either3::A(dedupe_properties(results)));
                results = vec![];
              }
              dynamic_args.push(Either3::C(IRPropsDynamicExpression {
                value,
                handler: true,
              }))
            } else {
              let element = context.reference(&mut context_block.dynamic);
              context.register_effect(
                context_block,
                context.is_operation(vec![&value]),
                OperationNode::SetDynamicEvents(SetDynamicEventsIRNode {
                  set_dynamic_events: true,
                  element,
                  value,
                }),
                Some(Rc::clone(&get_effect_order)),
                Some(Rc::clone(&get_operation_index)),
              );
            }
          } else {
            context.options.on_error.as_ref()(ErrorCodes::VOnNoExpression.message(), span);
          }
          continue;
        } else if collect_name && prop_name == "name" {
          name_prop = Some(prop.as_mut());
          continue;
        }

        let context_block = context_block as *mut BlockIRNode;
        if let Some(prop) = transform_prop(
          directives,
          prop,
          unsafe { &mut *node },
          context,
          unsafe { &mut *context_block },
          Rc::clone(&get_operation_index),
        ) {
          if is_component && !matches!(&prop.key, Expression::StringLiteral(_)) {
            // v-model:$name$="value"
            if !results.is_empty() {
              dynamic_args.push(Either3::A(dedupe_properties(results)));
              results = vec![];
            }
            dynamic_args.push(Either3::B(IRProp {
              key: prop.key,
              to_display_string: prop.to_display_string,
              modifier: prop.modifier,
              runtime_camelize: prop.runtime_camelize,
              handler: prop.handler,
              handler_modifiers: prop.handler_modifiers,
              model: prop.model,
              model_modifiers: prop.model_modifiers,
              values: vec![prop.value],
              dynamic: true,
              normalize: None,
            }));
          } else {
            // other static props
            results.push(prop)
          }
        }
      }
    }
  }

  // has dynamic key or {...obj}
  if !dynamic_args.is_empty()
    || results
      .iter()
      .any(|prop| !matches!(&prop.key, Expression::StringLiteral(_)))
  {
    // take rest of props as dynamic props
    if !results.is_empty() {
      dynamic_args.push(Either3::A(dedupe_properties(results)));
    }
    return PropsResult {
      dynamic: true,
      props: Either::A(dynamic_args),
      name_prop,
    };
  }

  PropsResult {
    dynamic: false,
    props: Either::B(dedupe_properties(results)),
    name_prop,
  }
}

#[allow(clippy::too_many_arguments)]
pub fn transform_prop<'a>(
  directives: &Directives<'a>,
  prop: &'a mut JSXAttribute<'a>,
  node: &'a mut JSXElement<'a>,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
  get_operation_index: GetIndex<'a>,
) -> Option<DirectiveTransformResult<'a>> {
  let name = resolve_prop_name(match &prop.name {
    JSXAttributeName::Identifier(name) => name.name.as_str(),
    JSXAttributeName::NamespacedName(name) => name.namespace.name.as_str(),
  })[0];

  let dir_name_raw = get_directive_name(name);
  match dir_name_raw {
    "bind" => return transform_v_bind(directives, prop, context),
    "on" => return transform_v_on(directives, prop, node, context, context_block),
    "model" => return transform_v_model(directives, prop, node, context, context_block),
    "show" => return transform_v_show(prop, context, context_block),
    "html" => return transform_v_html(directives, prop, node, context, context_block),
    "text" => return transform_v_text(directives, prop, node, context, context_block),
    _ => (),
  };

  if !is_built_in_directive(dir_name_raw) {
    if get_tag_name(node, context.options) == "slot" {
      context.options.on_error.as_ref()(
        ErrorCodes::VSlotUnexpectedDirectiveOnSlotOutlet.message(),
        prop.span,
      );
      return None;
    }
    let mut dir_name = Cow::Borrowed(dir_name_raw);
    let asset = if dir_name_raw
      .chars()
      .nth(1)
      .map(|c| c.is_uppercase())
      .unwrap_or_default()
    {
      false
    } else {
      let semantic = &context.options.semantic.borrow();
      let scope_id = semantic.nodes().get_node(node.node_id()).scope_id();
      let camelize_name = camelize(Cow::Borrowed(name));
      if semantic
        .scoping()
        .find_binding(scope_id, camelize_name.as_ref().into())
        .is_some()
      {
        dir_name = camelize_name;
        false
      } else {
        let directives = &mut context.ir.borrow_mut().directives;
        directives.insert(dir_name_raw);
        true
      }
    };

    let element = context.reference(&mut context_block.dynamic);
    context.register_operation(
      context_block,
      OperationNode::Directive(DirectiveIRNode {
        directive: true,
        element,
        dir: resolve_directive(prop, context.ast),
        name: dir_name,
        asset,
        builtin: false,
        model_type: None,
        local_select: false,
        once: *context.in_v_once.borrow(),
      }),
      Some(Rc::clone(&get_operation_index)),
    )
  }
  None
}

// Dedupe props in an object literal.
// Literal duplicated attributes would have been warned during the parse phase,
// however, it's possible to encounter duplicated `onXXX` handlers with different
// modifiers. We also need to merge static and dynamic class / style attributes.
pub fn dedupe_properties(results: Vec<DirectiveTransformResult>) -> Vec<IRProp> {
  let mut deduped = vec![];

  for result in results {
    let prop = IRProp {
      key: result.key,
      to_display_string: result.to_display_string,
      modifier: result.modifier,
      runtime_camelize: result.runtime_camelize,
      handler: result.handler,
      handler_modifiers: result.handler_modifiers,
      model: result.model,
      model_modifiers: result.model_modifiers,
      values: vec![result.value],
      dynamic: false,
      normalize: None,
    };
    // dynamic keys are always allowed
    let Expression::StringLiteral(key) = &prop.key else {
      deduped.push(prop);
      continue;
    };
    let name = key.value;
    if let Some(existing) = deduped.iter_mut().find(|i| {
      if let Expression::StringLiteral(key) = &i.key {
        key.value == name
      } else {
        false
      }
    })
    // prop names and event handler names can be the same but serve different purposes
    // e.g. `:appear="true"` is a prop while `@appear="handler"` is an event handler
    && existing.handler.eq(&prop.handler)
    {
      if prop.handler {
        // keep modifiers associated with each handler; codegen merges matching keys
        deduped.push(prop);
      } else if name == "style" || name == "class" {
        for value in prop.values {
          existing.values.push(value)
        }
      }
    } else {
      deduped.push(prop);
    }
  }
  deduped
}

/// Only a Transition renders its children without nested fragment markers; a
/// TransitionGroup keeps them (mirrors compiler-ssr for a vapor component).
pub fn is_transition_tag(tag: &str) -> bool {
  matches!(tag, "Transition" | "VaporTransition")
}

/// KeepAlive or VaporKeepAlive: a host that renders its single child in place,
/// so the child is the root of the component (`isKeepAliveTag` upstream).
pub fn is_keep_alive_tag(tag: &str) -> bool {
  matches!(tag, "KeepAlive" | "VaporKeepAlive")
}

/// Transition or TransitionGroup: hosts whose children render specially.
pub fn is_transition_host(tag: &str) -> bool {
  is_transition_tag(tag) || matches!(tag, "TransitionGroup" | "VaporTransitionGroup")
}
