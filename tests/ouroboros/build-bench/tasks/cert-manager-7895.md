# if certificate is already expired, it shown like a True

The customer complains that TLS connectivity to the site is broken.

I am going to check certificates:

```bash
$ kubectl get certificate -n thinkopp            thinkopp       
NAME       READY   SECRET         AGE
thinkopp   True    thinkopp-tls   185d
```

`True` - so I suppose that the certificates is not expired, let's dig further:

```bash
$ kubectl get certificate -n thinkopp            thinkopp -oyaml | yq .status
conditions:
  - lastTransitionTime: "2025-05-04T14:48:37Z"
    message: Certificate is up to date and has not expired
    observedGeneration: 5
    reason: Ready
    status: "True"
    type: Ready
  - lastTransitionTime: "2025-07-03T13:50:04Z"
    message: Renewing certificate as renewal was scheduled at 2025-07-03 13:50:04 +0000 UTC
    observedGeneration: 5
    reason: Renewing
    status: "True"
    type: Issuing
nextPrivateKeySecretName: thinkopp-xxtlg
notAfter: "2025-08-02T13:50:04Z"
notBefore: "2025-05-04T13:50:05Z"
renewalTime: "2025-07-03T13:50:04Z"
revision: 4
``` 

So we clearly see that the certificate is expired, the new one was not issues for any of reasons, but cert-manager reports that certificate is OK.

The cert-manager version:

```bash
$ helm ls -n cert-manager

NAME        	NAMESPACE   	REVISION	UPDATED                                	STATUS  	CHART               	APP VERSION
cert-manager	cert-manager	8       	2025-07-02 13:09:46.818314842 +0000 UTC	deployed	cert-manager-v1.18.2	v1.18.2  
```

# Expected behaviour

As soon as certificate expires, I am expecting, that the status of Certificate object would reflect the real situation. Now it just only deceives.
