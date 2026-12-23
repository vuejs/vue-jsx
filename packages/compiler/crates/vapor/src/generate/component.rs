use oxc_allocator::{ArenaVec, CloneIn, GetAllocator};
use oxc_ast::ast::{
  BinaryOperator, BindingPattern, ChainElement, Expression, IdentifierName, MemberExpression,
  ObjectPropertyKind, PropertyKey, Statement, Str, VariableDeclaration, VariableDeclarationKind,
  VariableDeclarator,
};

use common::check::is_constant_node;
use common::check::is_on;
use common::directive::Modifiers;
use common::directive::get_modifier_prop_name;
use common::expression::gen_getter;
use common::patch_flag::VaporSingleRoot;
use indexmap::IndexMap;
use napi::bindgen_prelude::Either3;

use oxc_span::SPAN;

use crate::generate::CodegenContext;
use crate::generate::directive::gen_directive_modifiers;
use crate::generate::event::gen_event_handler;
use crate::generate::expression::gen_expression;
use crate::generate::expression::gen_identifier;
use crate::generate::prop::gen_prop_key;
use crate::generate::prop::gen_prop_value;
use crate::generate::prop::get_static_prop_key_name_from_prop;
use crate::generate::prop::is_listener_prop;
use crate::generate::slot::gen_raw_slots;
use crate::generate::v_model::gen_model_handler;
use crate::ir::component::IRProp;
use crate::ir::component::IRProps;
use crate::ir::component::IRPropsStatic;
use crate::ir::index::BlockIRNode;
use crate::ir::index::CreateComponentIRNode;
use crate::transform::transform_element::{is_keep_alive_tag, is_transition_host};
use common::text::to_valid_asset_id;

pub fn gen_create_component<'a>(
  statements: &mut oxc_allocator::Vec<'a, Statement<'a>>,
  operation: CreateComponentIRNode<'a>,
  context: &'a CodegenContext<'a>,
  context_block: &'a mut BlockIRNode<'a>,
) {
  let ast = context.ast;
  let CreateComponentIRNode {
    tag,
    tag_span,
    root,
    props,
    slots,
    once,
    id,
    asset,
    use_create_element,
    custom_element,
    ns,
    wrapper_ns,
    ..
  } = operation;

  let is_built_in = !use_create_element
    && !asset
    && (is_transition_host(tag)
      || is_keep_alive_tag(tag)
      || matches!(tag, "Teleport" | "VaporTeleport" | "Suspense" | "suspense"));

  let tag = if use_create_element {
    Expression::new_string_literal(SPAN, Str::from_str_in(tag, ast), None, ast).into()
  } else if asset {
    Expression::new_identifier(
      SPAN,
      Str::from_str_in(&to_valid_asset_id(tag, "component"), ast),
      ast,
    )
    .into()
  } else if let Some((ns, rest)) = tag.split_once('.') {
    let mut expression = gen_identifier(ns, context, tag_span, None);
    for part in rest.split('.') {
      expression = MemberExpression::new_static_member_expression(
        SPAN,
        expression,
        IdentifierName::new(SPAN, part, ast),
        false,
        ast,
      )
      .into();
    }
    expression.into()
  } else {
    gen_expression(
      Expression::new_identifier(tag_span, Str::from_str_in(tag, ast), ast),
      context,
      None,
      false,
    )
    .into()
  };

  let mut raw_props = gen_raw_props(props, context);
  // the hint rides on the props: a group with none of its own gets no hint
  if let Some((ns, wrapper_tag)) = wrapper_ns
    && let Some(props) = raw_props
  {
    let mut arguments = ArenaVec::from_value_in(props.into(), ast);
    arguments.push(Expression::new_numeric_literal(SPAN, ns as f64, None, ast).into());
    if let Some(wrapper_tag) = wrapper_tag {
      arguments.push(
        Expression::new_string_literal(SPAN, Str::from_str_in(wrapper_tag, ast), None, ast).into(),
      );
    }
    raw_props = Some(Expression::new_call_expression(
      SPAN,
      Expression::new_identifier(
        SPAN,
        Str::from_str_in(context.options.helper("_setTagNs"), ast),
        ast,
      ),
      None,
      arguments,
      false,
      ast,
    ));
  }
  let _context_block = context_block as *mut BlockIRNode;
  let mut slot_declarations = Vec::new();
  let raw_slots = gen_raw_slots(
    slots,
    context,
    unsafe { &mut *_context_block },
    &mut slot_declarations,
    !is_built_in,
  );

  let mut arguments = ArenaVec::from_value_in(tag, ast);
  if let Some(raw_props) = raw_props {
    arguments.push(raw_props.into());
  } else if root != 0 || once || raw_slots.is_some() {
    arguments.push(Expression::new_null_literal(SPAN, ast).into());
  }
  if let Some(raw_slots) = raw_slots {
    arguments.push(raw_slots.into());
  } else if root != 0 || once {
    arguments.push(Expression::new_null_literal(SPAN, ast).into());
  }
  if root == 1 {
    arguments.push(Expression::new_boolean_literal(SPAN, true, ast).into());
  } else if root == VaporSingleRoot::SLOT as i32 {
    // the single root of a slot body (`VaporSingleRoot.SLOT`)
    arguments.push(Expression::new_numeric_literal(SPAN, root as f64, None, ast).into());
  } else if once {
    arguments.push(Expression::new_null_literal(SPAN, ast).into())
  }
  if once {
    arguments.push(Expression::new_boolean_literal(SPAN, true, ast).into());
  }
  // The component/plain-element helpers may fall back to a plain element at
  // runtime, which needs the surrounding namespace (1 = SVG, 2 = MathML).
  // HTML (0) is the default, so it is omitted to keep output minimal.
  if ns != 0 {
    while arguments.len() < 5 {
      arguments.push(Expression::new_null_literal(SPAN, ast).into());
    }
    arguments.push(Expression::new_numeric_literal(SPAN, ns as f64, None, ast).into());
  }
  if !slot_declarations.is_empty() {
    statements.push(Statement::VariableDeclaration(VariableDeclaration::boxed(
      SPAN,
      VariableDeclarationKind::Let,
      ArenaVec::from_iter_in(
        slot_declarations.iter().map(|name| {
          VariableDeclarator::new(
            SPAN,
            BindingPattern::new_binding_identifier(SPAN, Str::from_str_in(name, ast), ast),
            None,
            None,
            false,
            ast,
          )
        }),
        ast,
      ),
      false,
      ast,
    )));
  }
  statements.push(Statement::VariableDeclaration(VariableDeclaration::boxed(
    SPAN,
    VariableDeclarationKind::Const,
    ArenaVec::from_value_in(
      VariableDeclarator::new(
        SPAN,
        BindingPattern::new_binding_identifier(
          SPAN,
          Str::from_str_in(&format!("_n{id}"), ast),
          ast,
        ),
        None,
        Some(Expression::new_call_expression(
          SPAN,
          Expression::new_identifier(
            SPAN,
            Str::from_str_in(
              context.options.helper(if use_create_element {
                if custom_element {
                  "_createCustomElement"
                } else {
                  "_createPlainElement"
                }
              } else {
                "_createComponent"
              }),
              ast,
            ),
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
  )));
}

pub fn gen_raw_props<'a>(
  mut props: Vec<IRProps<'a>>,
  context: &'a CodegenContext<'a>,
) -> Option<Expression<'a>> {
  if props.is_empty() {
    return None;
  }
  let ast = context.ast;
  let mut entries: Vec<ObjectPropertyKind<'a>> = Vec::new();
  let has_static_props = matches!(&props[0], Either3::A(_));
  if has_static_props && let Either3::A(static_props) = props.remove(0) {
    entries.extend(collect_static_props(static_props, context));
  }
  if (!has_static_props || !props.is_empty())
    && let Some(sources) = gen_dynamic_props(props, context)
  {
    entries.push(ObjectPropertyKind::new_object_property(
      SPAN,
      PropertyKey::new_static_identifier(SPAN, Str::new_const("$"), ast),
      sources,
      false,
      ast,
    ));
  }
  if entries.is_empty() {
    return None;
  }
  Some(Expression::new_object_expression(
    SPAN,
    ArenaVec::from_iter_in(entries, ast),
    ast,
  ))
}

struct HandlerGroup<'a> {
  key_frag: PropertyKey<'a>,
  handlers: Vec<Expression<'a>>,
  index: usize,
}
fn add_handler<'a>(
  handler_groups: &mut IndexMap<String, HandlerGroup<'a>>,
  entries: &mut Vec<Option<ObjectPropertyKind<'a>>>,
  key_name: String,
  key_frag: PropertyKey<'a>,
  handler_exp: Expression<'a>,
) {
  if !handler_groups.contains_key(&key_name) {
    let index = entries.len();
    entries.push(None);
    handler_groups.insert(
      key_name.clone(),
      HandlerGroup {
        key_frag,
        index,
        handlers: vec![],
      },
    );
  }
  handler_groups
    .get_mut(&key_name)
    .unwrap()
    .handlers
    .push(handler_exp);
}

fn is_member_expression(expr: &Expression) -> bool {
  match expr.get_inner_expression() {
    Expression::StaticMemberExpression(_)
    | Expression::ComputedMemberExpression(_)
    | Expression::PrivateFieldExpression(_) => true,
    Expression::Identifier(id) => id.name != "undefined",
    Expression::ChainExpression(chain) => matches!(
      &chain.expression,
      ChainElement::StaticMemberExpression(_)
        | ChainElement::ComputedMemberExpression(_)
        | ChainElement::PrivateFieldExpression(_)
    ),
    _ => false,
  }
}

fn is_function_expr(expr: &Expression) -> bool {
  matches!(
    expr.get_inner_expression(),
    Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
  )
}

fn is_static_listener(prop: &IRProp) -> bool {
  let Some(value) = prop.values.first() else {
    return true;
  };
  if prop.handler {
    !is_member_expression(value)
  } else {
    is_constant_node(value) || is_function_expr(value)
  }
}

fn collect_static_props<'a>(
  props: IRPropsStatic<'a>,
  context: &'a CodegenContext<'a>,
) -> Vec<ObjectPropertyKind<'a>> {
  let ast = context.ast;
  let mut entries: Vec<Option<ObjectPropertyKind<'a>>> = Vec::new();
  // Keep every fixed key in source order. A group with a reactive listener
  // (or a model value such as v-model:onFoo) uses getters for all on* keys.
  let use_getters = props.iter().any(|prop| {
    if is_listener_prop(prop) {
      !is_static_listener(prop)
    } else {
      prop.model
        && matches!(
          &prop.key,
          Expression::StringLiteral(key) if is_on(key.value.as_str().unwrap_or_default())
        )
    }
  });
  if use_getters {
    let marker_key = Expression::new_identifier(
      SPAN,
      Str::from_str_in(context.options.helper("_listenerGetters"), ast),
      ast,
    );
    entries.push(Some(ObjectPropertyKind::new_object_property(
      SPAN,
      marker_key.into(),
      Expression::new_boolean_literal(SPAN, true, ast),
      true,
      ast,
    )));
  }
  let mut handler_groups: IndexMap<String, HandlerGroup<'a>> = IndexMap::new();

  for mut prop in props {
    if is_listener_prop(&prop) {
      let key_name = get_static_prop_key_name_from_prop(&prop, false);
      let value_is_function = prop.values.first().is_some_and(is_function_expr);
      let options = prop
        .handler_modifiers
        .as_ref()
        .map(|modifiers| modifiers.options.clone())
        .unwrap_or_default();
      let handler = if prop.handler {
        let (keys, non_keys) = prop
          .handler_modifiers
          .take()
          .map(|modifiers| (modifiers.keys, modifiers.non_keys))
          .unwrap_or_default();
        gen_event_handler(context, prop.values, &keys, &non_keys)
      } else {
        let value = prop.values.into_iter().next().unwrap();
        let handler = gen_expression(value, context, None, false);
        if use_getters && !value_is_function {
          Expression::new_parenthesized_expression(SPAN, handler, ast)
        } else {
          handler
        }
      };
      let key_frag = gen_prop_key(
        prop.key,
        prop.runtime_camelize,
        prop.modifier,
        prop.handler,
        options,
        false,
        context,
      );
      add_handler(
        &mut handler_groups,
        &mut entries,
        key_name,
        key_frag,
        handler,
      );
      continue;
    }

    let model = prop.model;
    let model_key = if model {
      Some(prop.key.clone_in(ast.allocator()))
    } else {
      None
    };
    let model_value = if model {
      prop
        .values
        .first()
        .map(|value| value.clone_in(ast.allocator()))
    } else {
      None
    };
    let model_modifiers = if model {
      prop.model_modifiers.clone()
    } else {
      None
    };
    entries.push(Some(gen_prop(prop, context, true)));
    if let (Some(model_key), Some(model_value)) = (model_key, model_value) {
      let name = match &model_key {
        Expression::StringLiteral(key) => key.value.as_str().unwrap_or_default().to_string(),
        _ => String::new(),
      };
      let key_name = format!("onUpdate:{name}");
      let handler = gen_model_handler(model_value, context);
      let key_frag = PropertyKey::new_static_identifier(
        SPAN,
        Str::from_str_in(&format!("\"{key_name}\""), ast),
        ast,
      );
      add_handler(
        &mut handler_groups,
        &mut entries,
        key_name,
        key_frag,
        handler,
      );
      if let Some(model_modifiers) = model_modifiers
        && !model_modifiers.is_empty()
      {
        let modifiers_key = PropertyKey::new_static_identifier(
          SPAN,
          Str::from_str_in(&get_modifier_prop_name(&name), ast),
          ast,
        );
        entries.push(Some(ObjectPropertyKind::new_object_property(
          SPAN,
          modifiers_key,
          Expression::ObjectExpression(gen_directive_modifiers(model_modifiers, ast)),
          false,
          ast,
        )));
      }
    }
  }

  for group in handler_groups.into_values() {
    let mut handlers = group.handlers;
    let handler_value = if handlers.len() > 1 {
      Expression::new_array_expression(
        SPAN,
        ArenaVec::from_iter_in(handlers.into_iter().map(|e| e.into()), ast),
        ast,
      )
    } else {
      handlers.remove(0)
    };
    let value = if use_getters {
      gen_getter(handler_value, ast)
    } else {
      handler_value
    };
    entries[group.index] = Some(ObjectPropertyKind::new_object_property(
      SPAN,
      group.key_frag,
      value,
      false,
      ast,
    ));
  }
  entries.into_iter().flatten().collect()
}

fn gen_dynamic_props<'a>(
  props: Vec<IRProps<'a>>,
  context: &'a CodegenContext<'a>,
) -> Option<Expression<'a>> {
  let ast = context.ast;
  let mut frags: Vec<Expression<'a>> = Vec::new();
  for prop in props {
    match prop {
      Either3::A(p) => {
        if !p.is_empty() {
          let entries = collect_static_props(p, context);
          if !entries.is_empty() {
            frags.push(Expression::new_object_expression(
              SPAN,
              ArenaVec::from_iter_in(entries, ast),
              ast,
            ));
          }
        }
      }
      Either3::B(prop) => {
        let mut properties: Vec<ObjectPropertyKind<'a>> = Vec::new();
        let model = prop.model;
        let model_key = if model {
          Some(prop.key.clone_in(ast.allocator()))
        } else {
          None
        };
        let model_value = if model {
          prop
            .values
            .first()
            .map(|value| value.clone_in(ast.allocator()))
        } else {
          None
        };
        let model_modifiers = if model {
          prop.model_modifiers.clone()
        } else {
          None
        };
        properties.push(gen_prop(prop, context, false));
        if let (Some(key), Some(value)) = (model_key, model_value) {
          gen_dynamic_model_props(&mut properties, key, value, model_modifiers, context);
        }
        frags.push(gen_getter(
          Expression::new_object_expression(SPAN, ArenaVec::from_iter_in(properties, ast), ast),
          ast,
        ));
      }
      Either3::C(prop) => {
        let expression = gen_expression(prop.value, context, None, false);
        let expression = if prop.handler {
          Expression::new_call_expression(
            SPAN,
            Expression::new_identifier(
              SPAN,
              Str::from_str_in(context.options.helper("_toHandlers"), ast),
              ast,
            ),
            None,
            ArenaVec::from_value_in(expression.into(), ast),
            false,
            ast,
          )
        } else {
          expression
        };
        frags.push(gen_getter(expression, ast));
      }
    }
  }
  if !frags.is_empty() {
    return Some(Expression::new_array_expression(
      SPAN,
      ArenaVec::from_iter_in(frags.into_iter().map(|i| i.into()), ast),
      ast,
    ));
  }
  None
}

fn gen_dynamic_model_props<'a>(
  properties: &mut Vec<ObjectPropertyKind<'a>>,
  key: Expression<'a>,
  value: Expression<'a>,
  model_modifiers: Option<Vec<String>>,
  context: &'a CodegenContext<'a>,
) {
  let ast = context.ast;
  let handler_value = gen_model_handler(value, context);
  if let Expression::StringLiteral(key_lit) = &key {
    let name = key_lit.value.as_str().unwrap_or_default().to_string();
    let key_name = format!("onUpdate:{name}");
    properties.push(ObjectPropertyKind::new_object_property(
      SPAN,
      PropertyKey::new_static_identifier(
        SPAN,
        Str::from_str_in(&format!("\"{key_name}\""), ast),
        ast,
      ),
      handler_value,
      false,
      ast,
    ));
    if let Some(model_modifiers) = model_modifiers
      && !model_modifiers.is_empty()
    {
      let modifiers_key = PropertyKey::new_static_identifier(
        SPAN,
        Str::from_str_in(&get_modifier_prop_name(&name), ast),
        ast,
      );
      properties.push(ObjectPropertyKind::new_object_property(
        SPAN,
        modifiers_key,
        Expression::ObjectExpression(gen_directive_modifiers(model_modifiers, ast)),
        false,
        ast,
      ));
    }
  } else {
    let update_key = Expression::new_binary_expression(
      SPAN,
      Expression::new_string_literal(SPAN, Str::new_const("onUpdate:"), None, ast),
      BinaryOperator::Addition,
      gen_expression(key.clone_in(ast.allocator()), context, None, false),
      ast,
    );
    properties.push(ObjectPropertyKind::new_object_property(
      SPAN,
      update_key.into(),
      handler_value,
      true,
      ast,
    ));
    if let Some(model_modifiers) = model_modifiers
      && !model_modifiers.is_empty()
    {
      let modifiers_key = Expression::new_binary_expression(
        SPAN,
        gen_expression(key, context, None, false),
        BinaryOperator::Addition,
        Expression::new_string_literal(SPAN, Str::new_const("Modifiers"), None, ast),
        ast,
      );
      properties.push(ObjectPropertyKind::new_object_property(
        SPAN,
        modifiers_key.into(),
        Expression::ObjectExpression(gen_directive_modifiers(model_modifiers, ast)),
        true,
        ast,
      ));
    }
  }
}

fn gen_prop<'a>(
  prop: IRProp<'a>,
  context: &'a CodegenContext<'a>,
  is_static: bool,
) -> ObjectPropertyKind<'a> {
  let ast = context.ast;
  let direct_static_literal = is_direct_static_literal_prop(&prop);
  let IRProp {
    key,
    to_display_string,
    modifier,
    runtime_camelize,
    handler,
    handler_modifiers,
    model: _,
    model_modifiers: _,
    values,
    dynamic: _,
    normalize,
  } = prop;
  let Modifiers {
    keys,
    non_keys,
    options,
  } = handler_modifiers.unwrap_or(Modifiers {
    keys: vec![],
    non_keys: vec![],
    options: vec![],
  });
  let value = if handler {
    gen_event_handler(context, values, &keys, &non_keys)
  } else {
    let mut values = gen_prop_value(values, normalize, context);
    if to_display_string {
      values = Expression::new_call_expression(
        SPAN,
        Expression::new_identifier(
          SPAN,
          Str::from_str_in(context.options.helper("_toDisplayString"), ast),
          ast,
        ),
        None,
        ArenaVec::from_value_in(values.into(), ast),
        false,
        ast,
      );
    }
    if is_static && !direct_static_literal {
      gen_getter(values, ast)
    } else {
      values
    }
  };

  let key = gen_prop_key(
    key,
    runtime_camelize,
    modifier,
    handler,
    options,
    false,
    context,
  );
  let computed = key.is_expression();
  ObjectPropertyKind::new_object_property(SPAN, key, value, computed, ast)
}

// Static literal values are safe to emit directly because reading them cannot
// touch reactive state. Listener groups handle function values separately.
fn is_direct_static_literal_prop(prop: &IRProp) -> bool {
  matches!(prop.key, Expression::StringLiteral(_))
    && !prop.handler
    && !prop.model
    && prop.values.len() == 1
    && is_constant_node(&prop.values[0])
}
