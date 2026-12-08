// Middleware the routes use. The audit opens this file to see what each guard enforces.
export function requireUser(req: { user?: { id: string } }) {
  if (!req.user) throw new Error('401');
}

export function requireAdmin(req: { user?: { id: string; admin?: boolean } }) {
  if (!req.user?.admin) throw new Error('403');
}
