package io.github.tesseranotes.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TesseraStoragePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
