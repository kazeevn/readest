This is a personal fork, we can structure our development practices efficiently around it:
1. Unless prompted by the user, commit directly to `main`
2. There is no need to support other devices than Pixel 8a and Android API < 37
3. Android SDK is in `/Android/Sdk`, Google Tensor SDK is in `~/Android/google_tensor_ml_sdk`
4. Prompt the user if you need any system packages installed
5. Run `./scripts/build-android-fork.sh --reuse-frontend` from the repository root when the frontend is already built and unchanged. Omit `--reuse-frontend` for the first build or after frontend changes.
