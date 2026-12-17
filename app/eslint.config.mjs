import ts from 'typescript-eslint'
import vue from 'vue-eslint-parser'

export default [{
  files: ['studio/**/*.ts', 'studio/**/*.vue'],
  plugins: { '@typescript-eslint': ts.plugin },
  languageOptions: {
    parser: vue,
    parserOptions: {
      parser: ts.parser, project: './tsconfig.json', tsconfigRootDir: import.meta.dirname,
      extraFileExtensions: ['.vue'], sourceType: 'module',
    },
  },
  rules: {
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
  },
}]
