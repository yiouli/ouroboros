# App Health Unknown _blank space_ Caused by something:... _truncated_

<!-- If you are trying to resolve an environment-specific issue or have a one-off question about the edge case that does not require a feature then please consider asking a question in argocd slack [channel](https://argoproj.github.io/community/join-slack). -->

Checklist:

- [x] I've searched in the docs and FAQ for my answer: https://bit.ly/argocd-faq.
- [x] I've included steps to reproduce the bug.
- [x] I've pasted the output of `argocd version`.

**Describe the bug**

The space under App Health is poorly used, and the error is truncated

**To Reproduce**

1. Have an error that causes App Health to be unknown
2. Browse to the app
3. Look at the "square"

**Expected behavior**

Use the space better

In this case, the unellipsed text would be:
> Caused by apiextensions.k8s.io/CustomResourceDefinition:applicationsets.argoproj.io

But, it'd be better as:
>Caused by
>apiextensions.k8s.io/CustomResourceDefinition:
>applicationsets.argoproj.io
...

I'm not sure if there's more information here, but this information wasn't really enough for me to do something...

**Screenshots**

<!-- If applicable, add screenshots to help explain your problem. -->

<img width="792" height="284" alt="image" src="https://github.com/user-attachments/assets/461c926a-4b9a-49cd-b8bc-43b3dd7b6ca6" />

> Caused by apiextensions.k8s.io/CustomResourceDefinition:applicationsets.argoproj.io

**Version**

```json
{
    "Version": "v3.6.2",
    "BuildDate": "2026-11-18T19:03:00Z",
    "GitCommit": "8e8268ef2f3df99ca95663f5080fa6056f156805",
    "GitTag": "v3.6.2",
    "GitTreeState": "clean",
    "GoVersion": "go1.27.4",
    "Compiler": "gc",
    "Platform": "linux/amd64",
    "KustomizeVersion": "v5.8.3 2026-10-08T11:37:56Z",
    "HelmVersion": "v4.3.2+g8346aaa",
    "KubectlVersion": "v0.37.0",
    "JsonnetVersion": "v0.22.0"
}

```

**Logs**

```
Paste any relevant application logs here.
```
