export default {
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: [
        'src/config.ts',
        'src/nameFormat.ts',
        'src/store.ts',
        'src/tts.ts',
        'src/healthServer.ts',
      ],
      thresholds: {
        statements: 80,
        lines: 80,
      },
    },
  },
};
