use common::expression::gen_getter;
use napi::bindgen_prelude::Either3;
use oxc_allocator::ArenaVec;
use oxc_ast::ast::{
  Argument, BindingPattern, Expression, Statement, Str, VariableDeclaration,
  VariableDeclarationKind, VariableDeclarator,
};

use oxc_span::SPAN;

use crate::generate::CodegenContext;
use crate::generate::block::{SlotTemplates, gen_block, mark_slot_root_operations};
use crate::generate::component::gen_raw_props;
use crate::generate::expression::gen_expression;
use crate::generate::prop::gen_literal_object_props;
use crate::ir::component::IRProps;
use crate::ir::index::{BlockIRNode, SlotOutletIRNode};

pub fn gen_slot_outlet<'a>(
  statements: &mut oxc_allocator::Vec<'a, Statement<'a>>,
  oper: SlotOutletIRNode<'a>,
  context: &'a CodegenContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
) {
  let ast = context.ast;
  let SlotOutletIRNode {
    id,
    name,
    has_ref,
    fallback,
    props,
    flags,
    ..
  } = oper;

  let helper_name = if has_ref {
    "_createRefSlot"
  } else if !matches!(&name, Expression::StringLiteral(_)) && fallback.is_some() {
    "_createDynamicSlot"
  } else {
    "_createSlot"
  };

  let has_props = !props.is_empty();
  let slot_props = if has_props {
    gen_slot_props(props, context)
  } else {
    None
  };

  statements.push(Statement::VariableDeclaration(VariableDeclaration::boxed(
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
        Some(Expression::new_call_expression(
          SPAN,
          Expression::new_identifier(
            SPAN,
            Str::from_str_in(context.options.helper(helper_name), ast),
            ast,
          ),
          None,
          ArenaVec::from_iter_in(
            [
              if matches!(&name, Expression::StringLiteral(name) if name.value == "default")
                && !has_props
                && fallback.is_none()
                && flags == 0
              {
                None
              } else if let Expression::StringLiteral(name) = name {
                Some(Expression::new_string_literal(SPAN, name.value, None, ast).into())
              } else {
                Some(gen_getter(gen_expression(name, context, None, false), ast).into())
              },
              if let Some(slot_props) = slot_props {
                Some(slot_props.into())
              } else if fallback.is_some() || flags > 0 {
                Some(Expression::new_null_literal(SPAN, ast).into())
              } else {
                None
              },
              if let Some(mut fallback) = fallback {
                if *context.in_slot_block.borrow() {
                  // Forwarded fallback validity affects the owning slot's exposed branch;
                  mark_slot_root_operations(&mut fallback, context);
                }
                Some(
                  gen_block(
                    fallback,
                    context,
                    context_block,
                    ArenaVec::new_in(ast),
                    SlotTemplates::Untracked,
                  )
                  .into(),
                )
              } else if flags > 0 {
                Some(Expression::new_null_literal(SPAN, ast).into())
              } else {
                None
              },
              if flags > 0 {
                Some(Expression::new_numeric_literal(SPAN, flags as f64, None, ast).into())
              } else {
                None
              },
            ]
            .into_iter()
            .flatten(),
            ast,
          ),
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
  )));
}

fn gen_slot_props<'a>(
  props: Vec<IRProps<'a>>,
  context: &'a CodegenContext<'a>,
) -> Option<Expression<'a>> {
  if props.is_empty() {
    return None;
  }
  let ast = context.ast;
  // one group of static keys keeps the plain object shape; every other grouping
  // has to survive as its own merge argument
  if props.len() == 1
    && let Either3::A(group) = &props[0]
    && group
      .iter()
      .all(|prop| matches!(&prop.key, Expression::StringLiteral(_)))
  {
    return gen_raw_props(props, context).map(|raw_props| {
      Expression::new_call_expression(
        SPAN,
        Expression::new_identifier(
          SPAN,
          Str::from_str_in(context.options.helper("_createSlotProps"), ast),
          ast,
        ),
        None,
        ArenaVec::from_value_in(raw_props.into(), ast),
        false,
        ast,
      )
    });
  }

  let call = |name: &'a str, args: Vec<Argument<'a>>| {
    Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(
        SPAN,
        Str::from_str_in(context.options.helper(name), ast),
        ast,
      ),
      None,
      ArenaVec::from_iter_in(args, ast),
      false,
      ast,
    )
  };
  let handler_only =
    props.len() == 1 && matches!(&props[0], Either3::C(dynamic) if dynamic.handler);
  let mut groups = Vec::with_capacity(props.len());
  for group in props {
    groups.push(match group {
      Either3::A(group) => gen_literal_object_props(group, context, true),
      Either3::B(prop) => gen_literal_object_props(vec![prop], context, true),
      Either3::C(dynamic) => {
        let value = gen_expression(dynamic.value, context, None, false);
        if dynamic.handler {
          call("_toHandlers", vec![value.into()])
        } else {
          value
        }
      }
    });
  }
  let value = if groups.len() > 1 {
    // mergeProps normalizes class and style itself
    call("_mergeProps", groups.into_iter().map(Into::into).collect())
  } else if handler_only {
    groups.remove(0)
  } else {
    call(
      "_normalizeProps",
      vec![call("_guardReactiveProps", vec![groups.remove(0).into()]).into()],
    )
  };

  Some(call(
    "_createDynamicSlotProps",
    vec![gen_getter(value, ast).into()],
  ))
}
