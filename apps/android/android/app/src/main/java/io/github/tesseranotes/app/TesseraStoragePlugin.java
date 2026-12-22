package io.github.tesseranotes.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;

/** Storage helpers the stock Filesystem plugin does not offer. */
@CapacitorPlugin(name = "TesseraStorage")
public class TesseraStoragePlugin extends Plugin {

    /** Text shared into the app that the web side has not picked up yet. */
    private JSObject pendingShare = null;

    @Override
    public void load() {
        if (getActivity() != null) readShare(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        readShare(intent);
    }

    private void readShare(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (text == null) return;
        JSObject share = new JSObject();
        share.put("text", text);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        if (subject != null) share.put("subject", subject);
        // Handle each share once, even if the activity is recreated.
        intent.setAction(Intent.ACTION_MAIN);
        pendingShare = share;
        notifyListeners("shareReceived", share, true);
    }

    @PluginMethod
    public void takePendingShare(PluginCall call) {
        JSObject ret = new JSObject();
        if (pendingShare != null) {
            ret.put("share", pendingShare);
            pendingShare = null;
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void hasAllFilesAccess(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager();
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestAllFilesAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(intent);
            } catch (Exception e) {
                Intent fallback = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(fallback);
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void moveReplace(PluginCall call) {
        String from = call.getString("from");
        String to = call.getString("to");
        if (from == null || to == null) {
            call.reject("from and to are required");
            return;
        }
        try {
            try {
                Files.move(new File(from).toPath(), new File(to).toPath(),
                    StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(new File(from).toPath(), new File(to).toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not save file: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void documentsPath(PluginCall call) {
        File docs = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS);
        JSObject ret = new JSObject();
        ret.put("path", docs.getAbsolutePath());
        call.resolve(ret);
    }

    // ----- secrets: sync keys encrypted with an AES-GCM key that never leaves
    // the Android Keystore; the ciphertext lives in private SharedPreferences.

    private static final String SECRET_KEY_ALIAS = "tessera-secrets";
    private static final String SECRET_PREFS = "tessera-secrets";

    private SecretKey secretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(SECRET_KEY_ALIAS)) {
            return ((KeyStore.SecretKeyEntry) ks.getEntry(SECRET_KEY_ALIAS, null)).getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        kg.init(new KeyGenParameterSpec.Builder(SECRET_KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return kg.generateKey();
    }

    private SharedPreferences secretPrefs() {
        return getContext().getSharedPreferences(SECRET_PREFS, Context.MODE_PRIVATE);
    }

    private static boolean validSecretName(String name) {
        return name != null && name.matches("[a-z0-9-]{1,64}");
    }

    @PluginMethod
    public void secretSet(PluginCall call) {
        String name = call.getString("name");
        String value = call.getString("value");
        if (!validSecretName(name) || value == null) {
            call.reject("Bad secret");
            return;
        }
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, secretKey());
            byte[] ct = c.doFinal(value.getBytes(StandardCharsets.UTF_8));
            String stored = Base64.encodeToString(c.getIV(), Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP);
            if (!secretPrefs().edit().putString(name, stored).commit()) throw new Exception("could not write");
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not store secret: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void secretGet(PluginCall call) {
        String name = call.getString("name");
        if (!validSecretName(name)) {
            call.reject("Bad secret name");
            return;
        }
        JSObject ret = new JSObject();
        String stored = secretPrefs().getString(name, null);
        if (stored == null) {
            ret.put("value", null);
            call.resolve(ret);
            return;
        }
        try {
            String[] parts = stored.split(":", 2);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            ret.put("value", new String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8));
        } catch (Exception e) {
            // Key lost (for example after a restore to another phone): treat as signed out.
            ret.put("value", null);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void secretDelete(PluginCall call) {
        String name = call.getString("name");
        if (!validSecretName(name)) {
            call.reject("Bad secret name");
            return;
        }
        secretPrefs().edit().remove(name).commit();
        call.resolve();
    }
}
