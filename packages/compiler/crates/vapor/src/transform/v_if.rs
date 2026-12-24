use napi::Either;
use oxc_allocator::TakeIn;
use oxc_ast::ast::{Expression, JSXAttributeItem, JSXAttributeName, JSXChild, JSXElement};

use crate::{
  ir::index::{BlockIRNode, DynamicFlag, IRDynamicInfo, IfIRNode, OperationNode},
  transform::TransformContext,
};

use common::{
  check::is_constant_node,
  directive::Directives,
  error::ErrorCodes,
  expression::jsx_attribute_value_to_expression,
};

/// # SAFETY
pub unsafe fn transform_v_if<'a>(
  directives: &'a mut Directives<'a>,
  context_node: *mut JSXChild<'a>,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
  parent_node: &'a mut JSXChild<'a>,
  inherited_in_v_once: bool,
) -> Option<Box<dyn FnOnce() + 'a>> {
  let JSXChild::Element(node) = (unsafe { &mut *context_node }) else {
    return None;
  };
  let node = node as *mut oxc_allocator::Box<JSXElement>;

  let dir = directives
    .v_if
    .as_mut()
    .or(directives.v_else_if.as_mut().or(directives.v_else.as_mut()))
    .unwrap();
  let seen = &mut context.seen.borrow_mut();
  let start = dir.span.start;
  if seen.contains(&start) {
    return None;
  }
  seen.insert(start);

  let dir_name = dir.name.get_identifier().name;
  let dir_exp = dir
    .value
    .as_mut()
    .and_then(|value| jsx_attribute_value_to_expression(value, context.ast));
  if dir_name != "v-else" && dir_exp.is_none() {
    context.options.on_error.as_ref()(ErrorCodes::VIfNoExpression.message(), dir.span);
    return None;
  }

  let dynamic = &mut context_block.dynamic;
  dynamic.flags |= DynamicFlag::NonTemplate as i32;
  // Nested dynamic units are owned by an enclosing branch scope, so only mark
  // root-block branches with the compiler-proven no-scope flag.
  let allow_no_scope = context_block.root;
  if dir_name == "v-if" {
    let id = context.reference(dynamic);
    dynamic.flags |= DynamicFlag::Insert as i32;
    let block = context_block as *mut BlockIRNode;
    let exit_block = context.create_block(
      unsafe { &mut *context_node },
      unsafe { &mut *block },
      Expression::JSXElement(oxc_allocator::Box::new_in(
        unsafe { &mut *node }.take_in(&context.allocator),
        &context.allocator,
      )),
      false,
      Some(parent_node),
    );
    return Some(Box::new(move || {
      let block = exit_block();
      let in_v_once = *context.in_v_once.borrow();

      context_block.dynamic.operation = Some(Box::new(OperationNode::If(IfIRNode {
        id,
        positive_multi_root: is_multi_root_block(&block),
        positive_no_scope: allow_no_scope && can_skip_if_branch_scope(&block),
        negative_multi_root: false,
        negative_no_scope: false,
        positive: block,
        index: 0,
        once: in_v_once || is_constant_node(dir_exp.as_ref().unwrap()),
        condition: dir_exp.unwrap(),
        negative: None,
        anchor: None,
        append_index: None,
        parent: None,
        operation_index: Some(*context.operation_index.borrow()),
        effect_index: Some(*context.order.borrow()),
        slot_root: false,
      })));

      if let Some(OperationNode::If(head)) = context_block.dynamic.operation.as_deref_mut() {
        let head = head as *mut IfIRNode;
        context.if_heads.borrow_mut().push((head, in_v_once));
        *context.if_head.borrow_mut() = Some((head, in_v_once));
        *context.if_tail.borrow_mut() = Some(head);
      };
    }));
  }

  // a following `v-else[-if]` attaches to the chain the latest `v-if` among
  // this parent's children started; both ends are cached as the chain grows
  let (Some((_head, head_in_v_once)), Some(tail)) =
    (*context.if_head.borrow(), *context.if_tail.borrow())
  else {
    context.options.on_error.as_ref()(
      ErrorCodes::VElseNoAdjacentIf.message(),
      unsafe { &*node }.span,
    );
    return None;
  };
  let last_if_node = unsafe { &mut *tail };

  // Check if v-else was followed by v-else-if
  if dir_name == "v-else-if" && last_if_node.negative.is_some() {
    context.options.on_error.as_ref()(ErrorCodes::VElseNoAdjacentIf.message(), dir.span);
  };

  // vdom caches the whole conditional for `v-once` on its head and drops
  // `v-once` on the other branches: this branch is in v-once only through an
  // ancestor or the head
  let in_v_once = inherited_in_v_once || head_in_v_once;
  *context.in_v_once.borrow_mut() = in_v_once;
  if !in_v_once {
    // the branch element is transformed a second time when the block renders,
    // so its own `v-once` has to go or that pass freezes the branch content
    unsafe { &mut *node }
      .opening_element
      .attributes
      .retain(|attr| {
        !matches!(attr, JSXAttributeItem::Attribute(attr)
          if matches!(&attr.name, JSXAttributeName::Identifier(name) if name.name.as_str() == "v-once"))
      });
  }

  let exit_block = context.create_block(
    unsafe { &mut *context_node },
    context_block,
    Expression::JSXElement(oxc_allocator::Box::new_in(
      unsafe { &mut *node }.take_in(&context.allocator),
      &context.allocator,
    )),
    false,
    Some(parent_node),
  );

  Some(Box::new(move || {
    let block = exit_block();
    let is_else = dir_name == "v-else";
    let positive_multi_root = is_multi_root_block(&block);
    let positive_no_scope = allow_no_scope && can_skip_if_branch_scope(&block);
    let mut negative: Box<Either<BlockIRNode, IfIRNode>> = Box::new(if is_else {
      Either::A(block)
    } else {
      Either::B(IfIRNode {
        id: -1,
        positive_multi_root,
        positive_no_scope,
        negative_multi_root: false,
        negative_no_scope: false,
        positive: block,
        index: 0,
        once: *context.in_v_once.borrow() || is_constant_node(dir_exp.as_ref().unwrap()),
        condition: dir_exp.unwrap(),
        parent: None,
        anchor: None,
        append_index: None,
        negative: None,
        operation_index: None,
        effect_index: None,
        slot_root: false,
      })
    });
    if let Either::B(if_node) = &mut *negative {
      // a following `v-else[-if]` attaches to this branch
      *context.if_tail.borrow_mut() = Some(if_node as *mut IfIRNode);
    } else {
      last_if_node.negative_multi_root = positive_multi_root;
      last_if_node.negative_no_scope = positive_no_scope;
    }
    last_if_node.negative = Some(negative);
  }))
}

pub(crate) fn can_skip_if_branch_scope(block: &BlockIRNode) -> bool {
  if !block.effect.is_empty() || !block.operation.is_empty() {
    return false;
  }

  if block.returns.is_empty() || block.dynamic.children.len() != block.returns.len() {
    return false;
  }

  block.returns.iter().all(|id| {
    let Some(returned) = find_returned_dynamic(block, *id) else {
      return false;
    };
    returned.template.is_some()
      && returned.operation.is_none()
      && !returned.has_dynamic_child
      && (returned.flags & (DynamicFlag::Insert as i32 | DynamicFlag::NonTemplate as i32) == 0)
  })
}

fn find_returned_dynamic<'a>(block: &'a BlockIRNode, id: i32) -> Option<&'a IRDynamicInfo<'a>> {
  block
    .dynamic
    .children
    .iter()
    .find(|child| child.id.is_some_and(|i| i == id))
}

pub(crate) fn is_multi_root_block(block: &BlockIRNode) -> bool {
  // SSR renders a branch as a fragment unless its only child is an element,
  // so an empty `<template>` branch owns a fragment range instead
  if block.returns.is_empty() {
    return true;
  }
  if block.returns.len() == 1 && !block.node_text_only {
    // a branch whose only child is a nested `v-if` owns a fragment range too:
    // SSR renders it with `<!--if-->` anchors, not as a single element
    if let Some(returned) = find_returned_dynamic(block, block.returns[0])
      && returned
        .operation
        .as_deref()
        .is_some_and(|operation| matches!(operation, OperationNode::If(_)))
    {
      return true;
    }
    return false;
  }
  true
}
