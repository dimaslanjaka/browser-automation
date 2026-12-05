import path from 'upath';

process.env.ESLINT_USE_FLAT_CONFIG = 'true';

// Files to ignore across all lint-staged tasks
const shouldIgnore = (file) => {
  return /\.min\.(js|css)$/.test(file) || /(^|\/)\.yarn\//.test(file);
};

export default {
  // JS/TS/React files
  '**/*.{js,cjs,mjs,ts,jsx,tsx}': (files) => {
    if (!files.length) return [];
    const filtered = files.filter((file) => !shouldIgnore(file));
    if (!filtered.length) return [];
    // Return an array of ESLint commands for staged files
    return filtered.map((file) => `corepack yarn exec eslint --debug --fix --max-warnings=0 --cache "${file}"`);
  },

  // Prettier for JSON, CSS, SCSS, LESS, YAML, SQL
  '**/*.{json,css,scss,less,yml,yaml,sql}': (files) => {
    if (!files.length) return [];
    const filtered = files.filter((file) => !shouldIgnore(file));
    if (!filtered.length) return [];
    return filtered.map((file) => `corepack yarn exec prettier --list-different --write "${file}"`);
  },

  // PHP files
  '**/*.php': (files) => {
    if (!files.length) return [];
    const filtered = files.filter((file) => !shouldIgnore(file));
    if (!filtered.length) return [];
    return filtered.map((file) => `composer exec php-cs-fixer fix "${file}"`);
  },

  // Python files
  '**/*.py': (files) => {
    if (!files.length) return [];
    const filtered = files.filter((file) => !shouldIgnore(file));
    if (!filtered.length) return [];
    const cwd = process.cwd();
    const relativePaths = filtered.map((file) => path.relative(cwd, file));
    return relativePaths.map((file) => `py -m black "${file}"`);
  }
};
