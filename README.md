# app-kit

What every add-on app is built and deployed with:

- `@8loop/app-kit`, the package an app depends on by tag;
- the reusable `deploy.yml` an app repo's workflow calls on a push to its `main`;
- the platform's app image recipe;
- `app-kit check`, which an app passes before it is deployed;
- `dcs.json`, each DC's project, region and identity provider.

It starts empty; each part arrives with its own pull request. The repo is public, so an app repo can
call its workflow and install its package with no token. Only `apps-engineers` can write to it.

These files were seeded by 8loop's `terraform/apps/github`; from now on this repo owns them.
