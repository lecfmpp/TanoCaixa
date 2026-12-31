#!/bin/sh
# Roda UMA vez, por quem administra o projeto Firebase "tanocaixa" (antes: gcloud auth login e gh auth login).
# Cria a identidade que o GitHub usa para publicar o site, sem chave JSON (Workload Identity Federation),
# aceita só deste repositório, e grava as duas variáveis do repositório. Pode rodar de novo sem estragar nada.
set -eu
P=tanocaixa; REPO=lecfmpp/TanoCaixa; SA=github-deploy@$P.iam.gserviceaccount.com
NUM=$(gcloud projects describe $P --format='value(projectNumber)')
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com firebasehosting.googleapis.com --project $P
gcloud iam service-accounts describe $SA --project $P >/dev/null 2>&1 || gcloud iam service-accounts create github-deploy --project $P --display-name "Publicar o site pelo GitHub"
gcloud iam workload-identity-pools describe github --project $P --location global >/dev/null 2>&1 || gcloud iam workload-identity-pools create github --project $P --location global
gcloud iam workload-identity-pools providers describe lecfmpp-tanocaixa --project $P --location global --workload-identity-pool github >/dev/null 2>&1 ||
  gcloud iam workload-identity-pools providers create-oidc lecfmpp-tanocaixa --project $P --location global --workload-identity-pool github \
    --issuer-uri https://token.actions.githubusercontent.com --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository" \
    --attribute-condition "assertion.repository=='$REPO'"
# Publicar Hosting; os dois "viewer" são porque o firebase.json aponta endereços para Cloud Functions.
# Conta recém-criada leva um tempo para o Google enxergar: tenta de novo por até 2 minutos.
tenta() { for i in 1 2 3 4 5 6 7 8; do "$@" >/dev/null 2>&1 && return 0; echo "esperando o Google reconhecer a conta ($i/8)..."; sleep 15; done; "$@" >/dev/null; }
for papel in roles/firebasehosting.admin roles/cloudfunctions.viewer roles/run.viewer; do
  tenta gcloud projects add-iam-policy-binding $P --member serviceAccount:$SA --role $papel --condition None
done
tenta gcloud iam service-accounts add-iam-policy-binding $SA --project $P --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$NUM/locations/global/workloadIdentityPools/github/attribute.repository/$REPO"
gh variable set GCP_WIF_PROVIDER -R $REPO --body "projects/$NUM/locations/global/workloadIdentityPools/github/providers/lecfmpp-tanocaixa"
gh variable set GCP_SERVICE_ACCOUNT -R $REPO --body "$SA"
echo "Pronto. Teste: GitHub -> Actions -> Publicar o site -> Run workflow."
