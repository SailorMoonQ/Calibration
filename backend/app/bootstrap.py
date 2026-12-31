"""Native entry point for the packaged calibration service."""

from multiprocessing import freeze_support

if __name__ == "__main__":
    freeze_support()

    from app.main import main

    main()
