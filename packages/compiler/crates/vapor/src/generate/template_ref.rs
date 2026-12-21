use oxc_allocator::ArenaVec;
use oxc_ast::ast::{Expression, Statement, Str};

use oxc_span::SPAN;

use crate::generate::CodegenContext;
use crate::generate::expression::gen_expression;
use crate::ir::index::SetTemplateRefIRNode;

pub fn gen_set_template_ref<'a>(
  oper: SetTemplateRefIRNode<'a>,
  context: &'a CodegenContext<'a>,
) -> Statement<'a> {
  let ast = context.ast;

  let SetTemplateRefIRNode {
    element,
    value,
    ref_for,
    effect,
    ..
  } = oper;

  let element_ident =
    Expression::new_identifier(SPAN, Str::from_str_in(&format!("_n{element}"), ast), ast);

  // A static ref outside v-for never changes: lower it to the stateless helper
  // and skip the shared setter entirely.
  if !effect && !ref_for && matches!(&value, Expression::StringLiteral(_)) {
    let mut arguments = ArenaVec::new_in(ast);
    arguments.push(element_ident.into());
    arguments.push(gen_expression(value, context, None, false).into());
    return Statement::new_expression_statement(
      SPAN,
      Expression::new_call_expression(
        SPAN,
        Expression::new_identifier(
          SPAN,
          Str::from_str_in(context.options.helper("_setStaticTemplateRef"), ast),
          ast,
        ),
        None,
        arguments,
        false,
        ast,
      ),
      ast,
    );
  }

  let mut arguments = ArenaVec::new_in(ast);
  arguments.push(element_ident.into());
  arguments.push(gen_expression(value, context, None, false).into());

  if ref_for {
    arguments.push(Expression::new_boolean_literal(SPAN, true, ast).into());
  }

  Statement::new_expression_statement(
    SPAN,
    Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(SPAN, Str::new_const("_setTemplateRef"), ast), // will be generated in root scope
      None,
      arguments,
      false,
      ast,
    ),
    ast,
  )
}
