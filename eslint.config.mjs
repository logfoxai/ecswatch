import logfox from '@logfox/eslint-config';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
    ...logfox,
    {
        files: ['**/*.{ts,tsx}'],
        plugins: {'react-hooks': reactHooks},
        rules: {
            'react-hooks/rules-of-hooks': 'error',
            'react-hooks/exhaustive-deps': 'warn',
        },
    },
];
