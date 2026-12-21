use oxc_ast::ast::Expression;

use crate::{
  ir::index::{BlockIRNode, OperationNode, SetTemplateRefIRNode},
  transform::TransformContext,
};
use common::{directive::Directives, expression::jsx_attribute_value_to_expression};

/// # SAFETY
pub unsafe fn transform_template_ref<'a>(
  directives: &'a mut Directives<'a>,
  context: &'a TransformContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
) -> Option<Box<dyn FnOnce() + 'a>> {
  let dir = directives._ref.as_mut()?;
  let Some(value) = &mut dir.value else {
    return None;
  };
  let value = jsx_attribute_value_to_expression(value, context.ast)?;
  Some(Box::new(move || {
    // Read the outlet ref before its fallback becomes a <template>.
    if let Some(OperationNode::SlotOutlet(operation)) =
      context_block.dynamic.operation.as_deref_mut()
    {
      operation.has_ref = true;
    }
    let id = context.reference(&mut context_block.dynamic);
    let is_operation = context.is_operation(vec![&value]);
    let effect = !is_operation;
    let ref_for = *context.in_v_for.borrow() != 0;
    // A static ref with no v-for membership never changes, so it can use the
    // lightweight setStaticTemplateRef path and skip the shared setter.
    let is_static = !effect && !ref_for && matches!(&value, Expression::StringLiteral(_));
    if !is_static {
      context.ir.borrow_mut().has_template_ref = true;
    }

    context.register_effect(
      context_block,
      is_operation,
      OperationNode::SetTemplateRef(SetTemplateRefIRNode {
        set_template_ref: true,
        element: id,
        value,
        ref_for,
        effect,
      }),
      None,
      None,
    );
  }))
}
