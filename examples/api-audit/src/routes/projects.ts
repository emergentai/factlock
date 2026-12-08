import { requireUser } from '../auth.ts';

type Req = { user?: { id: string }; params: Record<string, string>; query: Record<string, string>; body: any };
declare const db: any;
declare const router: { get: Function; post: Function; delete: Function };

router.get('/projects', (req: Req) => {
  requireUser(req);
  // Every project of every user, unpaginated.
  return db.projects.findAll();
});

router.get('/projects/:id', (req: Req) => {
  requireUser(req);
  return db.projects.find({ id: req.params.id, owner: req.user!.id });
});

router.delete('/projects/:id', (req: Req) => {
  requireUser(req);
  // Signed in is checked; ownership is not.
  return db.projects.delete({ id: req.params.id });
});

router.post('/projects', (req: Req) => {
  requireUser(req);
  return db.projects.create({ name: String(req.body.name).slice(0, 100), owner: req.user!.id });
});
