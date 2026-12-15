/** Validate a recipe against recipe.schema.json (Draft 2020-12 subset). */

import schema from './recipe.schema.json' with {type: 'json'};

function fail(path, message) {
  return {ok: false, path, message};
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value, expected) {
  const options = Array.isArray(expected) ? expected : [expected];
  return options.some(option => {
    if (option === 'integer') return Number.isInteger(value);
    if (option === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (option === 'null') return value === null;
    if (option === 'array') return Array.isArray(value);
    if (option === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    return typeOf(value) === option;
  });
}

function validateNode(node, value, path) {
  if (node.type && !matchesType(value, node.type)) {
    return fail(path, `expected ${JSON.stringify(node.type)}, got ${typeOf(value)}`);
  }

  if (node.enum && !node.enum.includes(value)) {
    return fail(path, `value not in enum`);
  }

  if (typeof value === 'string') {
    if (node.minLength != null && value.length < node.minLength) {
      return fail(path, `string shorter than ${node.minLength}`);
    }
    if (node.maxLength != null && value.length > node.maxLength) {
      return fail(path, `string longer than ${node.maxLength}`);
    }
    if (node.pattern != null) {
      let re;
      try {
        re = new RegExp(node.pattern);
      } catch {
        return fail(path, `invalid schema pattern`);
      }
      if (!re.test(value)) {
        return fail(path, `string does not match pattern`);
      }
    }
  }

  if (Number.isInteger(value) && node.minimum != null && value < node.minimum) {
    return fail(path, `integer below ${node.minimum}`);
  }

  if (node.items != null) {
    if (!Array.isArray(value)) return fail(path, 'expected array');
    if (node.minItems != null && value.length < node.minItems) {
      return fail(path, `array shorter than ${node.minItems}`);
    }
    for (let i = 0; i < value.length; i++) {
      const child = validateNode(node.items, value[i], `${path}/${i}`);
      if (!child.ok) return child;
    }
  }

  if (node.properties != null || node.additionalProperties === false || node.required) {
    if (typeOf(value) !== 'object') return fail(path, 'expected object');
    const props = node.properties || {};
    if (node.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          return fail(`${path}/${key}`, 'additional property not allowed');
        }
      }
    }
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          return fail(`${path}/${key}`, 'required property missing');
        }
      }
    }
    for (const [key, childSchema] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const child = validateNode(childSchema, value[key], `${path}/${key}`);
      if (!child.ok) return child;
    }
  }

  return {ok: true};
}

/** @returns {{ok: true} | {ok: false, path: string, message: string}} */
export function validateRecipe(recipe) {
  return validateNode(schema, recipe, '');
}

export function loadRecipeSchema() {
  return structuredClone(schema);
}
