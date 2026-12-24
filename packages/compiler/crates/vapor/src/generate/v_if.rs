use common::expression::gen_getter;
use common::patch_flag::VaporIfFlags;
use napi::Either;
use oxc_allocator::ArenaVec;
use oxc_ast::ast::{
  ArrowFunctionBody, BinaryOperator, BindingPattern, Expression, FormalParameter,
  FormalParameterKind, FormalParameters, FunctionBody, Statement, Str, SwitchCase,
  VariableDeclaration, VariableDeclarationKind, VariableDeclarator,
};

use oxc_span::SPAN;

use crate::generate::CodegenContext;
use crate::generate::block::{
  SlotTemplates, gen_block, gen_block_content, get_single_template_factory,
};
use crate::generate::expression::gen_expression;
use crate::ir::index::{BlockIRNode, IfIRNode};

pub fn gen_if<'a>(
  oper: IfIRNode<'a>,
  context: &'a CodegenContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
) -> Statement<'a> {
  let ast = context.ast;
  let IfIRNode {
    id,
    condition,
    positive,
    negative,
    positive_multi_root,
    positive_no_scope,
    negative_multi_root,
    negative_no_scope,
    once,
    slot_root,
    index,
    ..
  } = oper;

  let context_block_ptr = context_block as *mut BlockIRNode;

  let (selector, render, flags, no_scope_mask, multi_root_mask) = if negative.is_none() {
    let selector = gen_getter(gen_expression(condition, context, None, false), ast);
    let render = gen_block(
      positive,
      context,
      unsafe { &mut *context_block_ptr },
      ArenaVec::new_in(ast),
      SlotTemplates::Untracked,
    );
    let flags = gen_if_flags(false, once, slot_root, None);
    let no_scope_mask = if positive_no_scope {
      Some(Expression::new_numeric_literal(SPAN, 1.0, None, ast))
    } else {
      None
    };
    let multi_root_mask = if positive_multi_root {
      Some(Expression::new_numeric_literal(SPAN, 1.0, None, ast))
    } else {
      None
    };
    (selector, render, flags, no_scope_mask, multi_root_mask)
  } else {
    // Multi-branch chain (`v-if / v-else` or `v-if / v-else-if`):
    // `select` returns `0..N-1` for matching branches, or `~N` when no branch
    // matches (without `v-else`).
    let mut conditions = vec![condition];
    let mut branches = vec![positive];
    let mut no_scope_bits = vec![positive_no_scope];
    let mut multi_root_bits = vec![positive_multi_root];
    let mut has_else = false;
    let mut slot_root_any = slot_root;
    let mut tail_negative_multi_root = negative_multi_root;
    let mut tail_negative_no_scope = negative_no_scope;
    let mut negative = negative;

    while let Some(neg) = negative.take() {
      match *neg {
        Either::B(next) => {
          let IfIRNode {
            condition,
            positive,
            negative: next_negative,
            positive_multi_root,
            positive_no_scope,
            negative_multi_root,
            negative_no_scope,
            slot_root: next_slot_root,
            ..
          } = next;
          conditions.push(condition);
          branches.push(positive);
          no_scope_bits.push(positive_no_scope);
          multi_root_bits.push(positive_multi_root);
          slot_root_any |= next_slot_root;
          tail_negative_multi_root = negative_multi_root;
          tail_negative_no_scope = negative_no_scope;
          negative = next_negative;
        }
        Either::A(block) => {
          has_else = true;
          branches.push(block);
          no_scope_bits.push(tail_negative_no_scope);
          multi_root_bits.push(tail_negative_multi_root);
          break;
        }
      }
    }

    let branch_count = branches.len() as i32;
    let tail = if has_else {
      branch_count - 1
    } else {
      -branch_count - 1
    };
    let mut selector_expr = Expression::new_numeric_literal(SPAN, tail as f64, None, ast);
    for (i, condition) in conditions.into_iter().enumerate().rev() {
      let test = gen_expression(condition, context, None, false);
      selector_expr = Expression::new_conditional_expression(
        SPAN,
        test,
        Expression::new_numeric_literal(SPAN, i as f64, None, ast),
        selector_expr,
        ast,
      );
    }
    let selector = gen_getter(selector_expr, ast);

    let mut body = ArenaVec::new_in(ast);
    let total = branches.len();
    let use_switch = total > 3;
    let mut cases = ArenaVec::new_in(ast);
    for (i, branch) in branches.into_iter().enumerate() {
      let factory = get_single_template_factory(&branch);
      let is_last = i + 1 == total;
      if use_switch {
        let test = (!is_last).then(|| {
          Expression::new_numeric_literal(SPAN, i as f64, None, ast)
        });
        let mut consequent = ArenaVec::new_in(ast);
        if let Some(template) = factory {
          consequent.push(return_template_call(template, ast));
        } else {
          let statements = gen_block_content(
            Some(branch),
            context,
            unsafe { &mut *context_block_ptr },
            None,
          );
          consequent.push(Statement::new_block_statement(SPAN, statements, ast));
        }
        cases.push(SwitchCase::new(SPAN, test, consequent, ast));
        continue;
      }
      if is_last {
        if let Some(template) = factory {
          body.push(return_template_call(template, ast));
        } else {
          body.extend(gen_block_content(
            Some(branch),
            context,
            unsafe { &mut *context_block_ptr },
            None,
          ));
        }
      } else {
        let consequent = if let Some(template) = factory {
          return_template_call(template, ast)
        } else {
          let statements = gen_block_content(
            Some(branch),
            context,
            unsafe { &mut *context_block_ptr },
            None,
          );
          Statement::new_block_statement(SPAN, statements, ast)
        };
        let test = Expression::new_binary_expression(
          SPAN,
          Expression::new_identifier(SPAN, Str::new_const("_i"), ast),
          BinaryOperator::StrictEquality,
          Expression::new_numeric_literal(SPAN, i as f64, None, ast),
          ast,
        );
        body.push(Statement::new_if_statement(
          SPAN,
          test,
          consequent,
          None,
          ast,
        ));
      }
    }
    if use_switch {
      body.push(Statement::new_switch_statement(
        SPAN,
        Expression::new_identifier(SPAN, Str::new_const("_i"), ast),
        cases,
        ast,
      ));
    }

    let params = FormalParameters::boxed(
      SPAN,
      FormalParameterKind::ArrowFormalParameters,
      ArenaVec::from_value_in(
        FormalParameter::new_plain(
          SPAN,
          BindingPattern::new_binding_identifier(SPAN, Str::new_const("_i"), ast),
          ast,
        ),
        ast,
      ),
      None,
      ast,
    );
    let render = Expression::new_arrow_function_expression(
      SPAN,
      false,
      None,
      params,
      None,
      ArrowFunctionBody::FunctionBody(FunctionBody::boxed(
        SPAN,
        ArenaVec::new_in(ast),
        body,
        ast,
      )),
      ast,
    );

    let flags = gen_if_flags(
      true,
      once,
      slot_root_any,
      if once { None } else { Some(index) },
    );
    let no_scope_mask = gen_branch_mask(&no_scope_bits, ast);
    let multi_root_mask = gen_branch_mask(&multi_root_bits, ast);
    (selector, render, flags, no_scope_mask, multi_root_mask)
  };

  let mut arguments = ArenaVec::new_in(ast);
  arguments.push(selector.into());
  arguments.push(render.into());
  if flags.is_some() || no_scope_mask.is_some() || multi_root_mask.is_some() {
    arguments.push(
      Expression::new_numeric_literal(SPAN, flags.unwrap_or(0) as f64, None, ast).into(),
    );
    if no_scope_mask.is_some() || multi_root_mask.is_some() {
      arguments.push(
        no_scope_mask
          .unwrap_or_else(|| Expression::new_numeric_literal(SPAN, 0.0, None, ast))
          .into(),
      );
      if let Some(multi_root_mask) = multi_root_mask {
        arguments.push(multi_root_mask.into());
      }
    }
  }

  let expression = Expression::new_call_expression(
    SPAN,
    Expression::new_identifier(
      SPAN,
      Str::from_str_in(context.options.helper("_createIf"), ast),
      ast,
    ),
    None,
    arguments,
    false,
    ast,
  );

  Statement::VariableDeclaration(VariableDeclaration::boxed(
    SPAN,
    VariableDeclarationKind::Const,
    ArenaVec::from_value_in(
      VariableDeclarator::new(
        SPAN,
        BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(&format!("_n{}", id), ast),
          ast,
        ),
        None,
        Some(expression),
        false,
        ast,
      ),
      ast,
    ),
    false,
    ast,
  ))
}

fn return_template_call<'a>(
  template: i32,
  ast: &'a oxc_ast::builder::AstBuilder<'a>,
) -> Statement<'a> {
  Statement::new_return_statement(
    SPAN,
    Some(Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(SPAN, Str::from_str_in(&format!("_t{template}"), ast), ast),
      None,
      ArenaVec::new_in(ast),
      false,
      ast,
    )),
    ast,
  )
}

fn gen_if_flags(in_chain: bool, once: bool, slot_root: bool, index: Option<i32>) -> Option<i32> {
  let mut flags = 0;
  if once {
    flags |= VaporIfFlags::Once as i32;
  }
  if in_chain {
    flags |= VaporIfFlags::Chain as i32;
  }
  if slot_root {
    flags |= VaporIfFlags::SlotRoot as i32;
  }
  if !once
    && let Some(index) = index
  {
    flags |= (index + 1) << VaporIfFlags::IndexShift as i32;
  }
  (flags != 0).then_some(flags)
}

fn gen_branch_mask<'a>(
  bits: &[bool],
  ast: &'a oxc_ast::builder::AstBuilder<'a>,
) -> Option<Expression<'a>> {
  if !bits.iter().any(|bit| *bit) {
    return None;
  }
  if bits.len() <= 32 {
    let mut mask: u32 = 0;
    for (i, bit) in bits.iter().enumerate() {
      if *bit {
        mask |= 1 << i;
      }
    }
    return Some(Expression::new_numeric_literal(
      SPAN,
      mask as f64,
      None,
      ast,
    ));
  }
  let mut words = vec![0u32; bits.len().div_ceil(32)];
  for (i, bit) in bits.iter().enumerate() {
    if *bit {
      words[i >> 5] |= 1 << (i & 31);
    }
  }
  Some(Expression::new_array_expression(
    SPAN,
    ArenaVec::from_iter_in(
      words
        .into_iter()
        .map(|word| Expression::new_numeric_literal(SPAN, word as f64, None, ast).into()),
      ast,
    ),
    ast,
  ))
}
