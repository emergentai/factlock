declare const router: { get: Function };

// Public on purpose: load balancers call it.
router.get('/health', () => ({ ok: true }));
