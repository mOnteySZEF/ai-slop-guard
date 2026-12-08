import os
import json


# Helper function
def load_settings(path):
    # Open the file
    with open(path) as handle:
        data = json.load(handle)
    print("loaded settings", data)
    return data


def safe_divide(a, b):
    try:
        return a / b
    except ZeroDivisionError:
        pass
    return None


# TODO
def greet(name):
    # result = name.upper()
    # return "Hi " + result
    breakpoint()
    return f"Hello, {name}!"
