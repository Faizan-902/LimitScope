const browserGlobals = Object.fromEntries([
  'AbortController', 'Blob', 'CustomEvent', 'document', 'Event', 'File', 'FileReader', 'FormData',
  'HTMLElement', 'localStorage', 'navigator', 'PopStateEvent', 'setTimeout', 'clearTimeout',
  'TextEncoder', 'URL', 'URLSearchParams', 'window',
].map((name) => [name, 'readonly']));

// ESLint's core scope analysis does not count JSX tags as variable reads.
const jsxUsesVariables = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        let name = node.name;
        while (name.type === 'JSXMemberExpression') name = name.object;
        if (name.type === 'JSXIdentifier' && (name !== node.name || /^[A-Z]/.test(name.name))) {
          context.sourceCode.markVariableAsUsed(name.name, node);
        }
      },
    };
  },
};

export default [
  {
    ignores: ['**/node_modules/**', 'coverage/**', 'dist/**', 'build/**'],
  },
  {
    files: ['**/*.js', 'src/client/src/**/*.jsx', 'tests/frontend/**/*.jsx'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
    rules: {
      'no-debugger': 'error',
      'no-duplicate-imports': 'error',
      'no-unreachable': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/client/src/**/*.jsx', 'tests/frontend/**/*.jsx'],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: browserGlobals,
    },
    plugins: { local: { rules: { 'jsx-uses-variables': jsxUsesVariables } } },
    rules: {
      'local/jsx-uses-variables': 'error',
    },
  },
];
