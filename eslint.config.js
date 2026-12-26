import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'sillytavern-extension/runtime/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.es2022,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'warn',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-alert': 'error',
      'no-restricted-globals': [
        'error',
        {
          name: 'alert',
          message: '禁止调用原生 alert()，请使用内置通知或弹窗组件。',
        },
        {
          name: 'confirm',
          message: '禁止调用原生 confirm()，请使用内置确认弹窗组件。',
        },
        {
          name: 'prompt',
          message: '禁止调用原生 prompt()，请使用内置表单对话框。',
        },
      ],
    },
  },
  {
    files: [
      'scripts/**/*.mjs',
      'vite.config.ts',
      'vite.runtime.config.ts',
      'vitest.config.ts',
      'eslint.config.js',
    ],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2022,
      },
    },
  },
  {
    // Core architectural boundary: core layers MUST stay 100% pure TypeScript with zero React dependency.
    files: [
      'src/sdk.ts',
      'src/schema/**/*.ts',
      'src/engine/**/*.ts',
      'src/generators/**/*.ts',
      'src/bridge/**/*.ts',
      'src/runtime/**/*.ts',
      'src/renderer/**/*.ts',
      'src/themes/**/*.ts',
      'src/integration/**/*.ts',
      'src/adapters/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'react',
              message: 'Core layers (schema/engine/bridge/runtime/renderer/themes/integration/adapters) must remain 100% React-free.',
            },
            {
              name: 'react-dom',
              message: 'Core layers (schema/engine/bridge/runtime/renderer/themes/integration/adapters) must remain 100% React-free.',
            },
            {
              name: 'lucide-react',
              message: 'Core layers must not import UI icon libraries.',
            },
          ],
          patterns: [
            {
              group: ['react/*', 'react-dom/*', '@/ui/*', '../ui/*', '../../ui/*'],
              message: 'Core layers must not depend on React or src/ui.',
            },
          ],
        },
      ],
    },
  },
  {
    // Extra headless guarantee: schema, engine, generators & bridge must never touch browser globals directly.
    files: ['src/schema/**/*.ts', 'src/engine/**/*.ts', 'src/generators/**/*.ts', 'src/bridge/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.es2022,
      },
    },
  },
);
