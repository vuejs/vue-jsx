use common::text::get_text_like_value;
use oxc_allocator::ArenaVec;
use oxc_ast::ast::{
  Argument, BindingPattern, Expression, Statement, Str, VariableDeclaration,
  VariableDeclarationKind, VariableDeclarator,
};

use oxc_span::SPAN;

use crate::generate::CodegenContext;
use crate::generate::expression::gen_expression;
use crate::ir::index::GetTextChildIRNode;
use crate::ir::index::SetNodesIRNode;
use crate::ir::index::SetTextIRNode;
use common::check::is_constant_node;

pub fn gen_set_text<'a>(
  oper: SetTextIRNode<'a>,
  context: &'a CodegenContext<'a>,
  once: bool,
) -> Statement<'a> {
  let ast = context.ast;
  let SetTextIRNode {
    element,
    values,
    generated,
    ..
  } = oper;
  let mut arguments = ArenaVec::new_in(ast);
  arguments.push(
    Expression::new_identifier(
      SPAN,
      Str::from_str_in(
        &format!("{}{}", if generated { "_x" } else { "_n" }, element),
        ast,
      ),
      ast,
    )
    .into(),
  );
  combine_values(&mut arguments, values, context, true, true);
  Statement::new_expression_statement(
    SPAN,
    Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(
        SPAN,
        Str::from_str_in(
          context
            .options
            .helper(if once { "_setTextOnce" } else { "_setText" }),
          ast,
        ),
        ast,
      ),
      None,
      arguments,
      false,
      ast,
    ),
    ast,
  )
}

pub fn gen_get_text_child<'a>(
  oper: GetTextChildIRNode,
  context: &'a CodegenContext<'a>,
) -> Statement<'a> {
  let ast = context.ast;
  let mut arguments = ArenaVec::new_in(ast);
  arguments.push(
    Expression::new_identifier(
      SPAN,
      Str::from_str_in(&format!("_n{}", oper.parent), ast),
      ast,
    )
    .into(),
  );
  arguments.push(Expression::new_boolean_literal(SPAN, true, ast).into());

  Statement::VariableDeclaration(VariableDeclaration::boxed(
    SPAN,
    VariableDeclarationKind::Const,
    ArenaVec::from_value_in(
      VariableDeclarator::new(
        SPAN,
        BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(&format!("_x{}", oper.parent), ast),
          ast,
        ),
        None,
        Some(Expression::new_call_expression(
          SPAN,
          Expression::new_identifier(
            SPAN,
            Str::from_str_in(context.options.helper("_child"), ast),
            ast,
          ),
          None,
          arguments,
          false,
          ast,
        )),
        false,
        ast,
      ),
      ast,
    ),
    false,
    ast,
  ))
}

pub fn gen_set_nodes<'a>(
  oper: SetNodesIRNode<'a>,
  context: &'a CodegenContext<'a>,
) -> Statement<'a> {
  let ast = context.ast;

  let SetNodesIRNode {
    element,
    generated,
    assigned,
    template,
    ..
  } = oper;

  let name = Str::from_str_in(
    &format!("{}{}", if generated { "_x" } else { "_n" }, element),
    ast,
  );
  let target = match template {
    Some(template) if assigned => Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(SPAN, Str::from_str_in(&format!("_t{template}"), ast), ast),
      None,
      ArenaVec::new_in(ast),
      false,
      ast,
    ),
    _ => Expression::new_identifier(SPAN, name, ast),
  };
  let call = gen_set_nodes_call(oper, context, target);

  if !assigned {
    return Statement::new_expression_statement(SPAN, call, ast);
  }

  // The block is whatever the run resolved to, so the call declares it: the template's
  // own node is the first argument, and what comes back replaces it when the run had
  // nodes to place beside it.
  if template.is_none() {
    return Statement::new_expression_statement(SPAN, call, ast);
  }
  Statement::VariableDeclaration(VariableDeclaration::boxed(
    SPAN,
    VariableDeclarationKind::Const,
    ArenaVec::from_value_in(
      VariableDeclarator::new(
        SPAN,
        BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(&format!("_n{element}"), ast),
          ast,
        ),
        None,
        Some(call),
        false,
        ast,
      ),
      ast,
    ),
    false,
    ast,
  ))
}

/// `setNodes(target, ...)`. The call hands back the block it produced, so a text run
/// nothing has inserted yet can be declared by its result — see `gen_self`.
fn gen_set_nodes_call<'a>(
  oper: SetNodesIRNode<'a>,
  context: &'a CodegenContext<'a>,
  target: Expression<'a>,
) -> Expression<'a> {
  let ast = context.ast;
  let SetNodesIRNode { values, once, .. } = oper;

  let mut arguments = ArenaVec::new_in(ast);
  arguments.push(target.into());
  combine_values(&mut arguments, values, context, once, false);

  Expression::new_call_expression(
    SPAN,
    Expression::new_identifier(
      SPAN,
      Str::from_str_in(context.options.helper("_setNodes"), ast),
      ast,
    ),
    None,
    arguments,
    false,
    ast,
  )
}

fn combine_values<'a>(
  arguments: &mut oxc_allocator::Vec<'a, Argument<'a>>,
  values: Vec<Expression<'a>>,
  context: &'a CodegenContext<'a>,
  once: bool,
  is_set_text: bool,
) {
  let ast = context.ast;

  for value in values {
    let should_wrap = !once
      && !is_set_text
      && !matches!(value, Expression::StringLiteral(_))
      && !is_constant_node(&value);
    let literal_expression_value = get_text_like_value(&value);
    let exp = gen_expression(value, context, None, should_wrap);
    if is_set_text && literal_expression_value.is_none() {
      // dynamic, wrap with toDisplayString
      arguments.push(
        Expression::new_call_expression(
          SPAN,
          Expression::new_identifier(
            SPAN,
            Str::from_str_in(context.options.helper("_toDisplayString"), ast),
            ast,
          ),
          None,
          ArenaVec::from_value_in(exp.into(), ast),
          false,
          ast,
        )
        .into(),
      )
    } else {
      arguments.push(exp.into());
    }
  }
}
