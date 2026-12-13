// Links to a project made before the app moved to /app still open it.
if (location.hash.startsWith('#/p/')) location.replace('/app' + location.hash);
